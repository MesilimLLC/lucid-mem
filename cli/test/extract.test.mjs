import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { run, tmpdir } from './helpers.mjs';
import { redact, sample } from '../bench/extract.mjs';
import { runAll } from '../bench/lib.mjs';

const EXTRACT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bench', 'extract.mjs');

const scratch = (t, prefix) => {
  const d = tmpdir(prefix);
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

function world(t, messages) {
  const amrHome = scratch(t, 'amrx-mem-');
  const fakeHome = scratch(t, 'amrx-home-');
  assert.equal(run(['ensure'], { amrHome, fakeHome }).status, 0);
  run(['add', 'prefers tabs over spaces'], { amrHome, fakeHome });
  const dir = path.join(fakeHome, '.claude', 'projects', 'projx');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'sess.jsonl'),
    messages.map((text) => JSON.stringify({ type: 'user', message: { content: text } })).join('\n')
  );
  return { amrHome, fakeHome };
}

function extract(t, { amrHome, fakeHome }, args) {
  const out = scratch(t, 'amrx-out-');
  const go = (extra = []) => {
    const r = spawnSync(process.execPath, [EXTRACT, '--out', out, ...args, ...extra], {
      encoding: 'utf8',
      env: {
        ...process.env,
        AMR_HOME: amrHome,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        APPDATA: path.join(fakeHome, 'AppData', 'Roaming'),
        LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'),
      },
    });
    return { status: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' };
  };
  return { out, go };
}

const MSGS = [
  'we decided the cache TTL should always be 300 seconds',
  'I prefer tabs over spaces everywhere, remember that',
  'looks good, ship it and then tell me what is next',
  'mail me at jane.doe@example.com with key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 please',
  'open C:\\Users\\jane\\proj\\a.txt and https://x.example/p?token=abc123 for the details',
];

test('redact masks emails, query strings, user paths, ips and credentials', () => {
  const t = redact('mail jane.doe@example.com at 10.1.2.3, see https://x.example/p?token=abc#f in C:\\Users\\jane\\proj and /home/jane/x');
  assert.ok(!/jane/.test(t), t);
  assert.ok(!/token=/.test(t), t);
  assert.ok(!/10\.1\.2\.3/.test(t), t);
  assert.match(t, /<email>/);
  assert.match(t, /<ip>/);
  assert.match(t, /<user>/);
  assert.ok(!redact('key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789').includes('abcdefghijklmnopqrstuvwxyz'));
});

test('sample is deterministic per seed and respects max', () => {
  const rows = Array.from({ length: 60 }, (_, i) => ({ text: i % 3 ? `we always use option number ${i} in this repo` : `looks fine to me, go ahead ${i}` }));
  const rng = (n) => () => ((n = (n * 1664525 + 1013904223) >>> 0) / 4294967296);
  const a = sample(rows, 20, rng(1)).map((m) => m.text);
  const b = sample(rows, 20, rng(1)).map((m) => m.text);
  assert.deepEqual(a, b);
  assert.equal(a.length, 20);
  assert.equal(new Set(a).size, 20);
});

test('extractor writes unlabeled redacted candidates and a corpus, no verdicts', (t) => {
  const w = world(t, MSGS);
  const { out, go } = extract(t, w, ['--days', '7']);
  const r = go();
  assert.equal(r.status, 0, r.stderr);
  const rows = fs
    .readFileSync(path.join(out, 'messages.candidates.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.ok(rows.length >= 3);
  for (const row of rows) {
    assert.equal(row.durable, null);
    assert.equal(row.covered, null);
    assert.ok(!/jane|token=|sk-ant/.test(row.text), row.text);
  }
  const corpus = fs.readFileSync(path.join(out, 'corpus.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(corpus.some((c) => /tabs over spaces/.test(c.text)));
  assert.match(corpus[0].id, /^[0-9a-f]{4,8}$/);
  assert.ok(fs.existsSync(path.join(out, 'LABELING.md')));
  assert.ok(fs.existsSync(path.join(out, 'meta.json')));
});

test('extractor refuses to overwrite existing files without --force', (t) => {
  const w = world(t, MSGS);
  const { out, go } = extract(t, w, ['--days', '7']);
  assert.equal(go().status, 0);
  fs.writeFileSync(path.join(out, 'messages.candidates.jsonl'), 'LABELED WORK\n');
  const again = go();
  assert.equal(again.status, 1);
  assert.match(again.stderr, /refusing to overwrite/);
  assert.equal(fs.readFileSync(path.join(out, 'messages.candidates.jsonl'), 'utf8'), 'LABELED WORK\n');
  assert.equal(go(['--force']).status, 0);
});

test('extractor refuses an output directory inside this repository', () => {
  const inside = path.join(path.dirname(EXTRACT), 'fixtures', 'private-gold');
  const r = spawnSync(process.execPath, [EXTRACT, '--out', inside], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /inside the repository/);
  assert.ok(!fs.existsSync(inside));
});

test('extractor rejects bad numeric flags', (t) => {
  const w = world(t, MSGS);
  const { go } = extract(t, w, ['--max', 'abc']);
  const r = go();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--max requires a positive integer/);
});

test('unlabeled candidate rows are rejected by the runner; labeled rows score', (t) => {
  const dir = scratch(t, 'amrx-gold-');
  fs.writeFileSync(
    path.join(dir, 'messages.jsonl'),
    [
      JSON.stringify({ id: 'g001', text: 'we always use tabs', durable: null, covered: null }),
      JSON.stringify({ id: 'g002', text: 'looks good', durable: false }),
    ].join('\n') + '\n'
  );
  assert.throws(() => runAll(dir), /lack a boolean "durable" label \(first: g001\)/);
  fs.writeFileSync(
    path.join(dir, 'messages.jsonl'),
    [
      JSON.stringify({ id: 'g001', text: 'we always use tabs', durable: true, covered: false }),
      JSON.stringify({ id: 'g002', text: 'looks good', durable: false }),
    ].join('\n') + '\n'
  );
  assert.equal(runAll(dir).flagger.n, 2);
});
