import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { run, tmpdir } from './helpers.mjs';
import { isInside, redact, sample, corpusRows } from '../bench/extract.mjs';
import { runAll, renderCorpus } from '../bench/lib.mjs';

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
        XDG_DATA_HOME: path.join(fakeHome, '.local', 'share'),
        XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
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
  assert.match(fs.readFileSync(path.join(out, 'LABELING.md'), 'utf8'), /from \d+ transcript file\(s\)/);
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

test('sample keeps a small stratum its share instead of starving it', () => {
  const rows = [
    { text: 'we always use tabs in this repo' },
    { text: 'never skip the lint step please' },
    { text: 'looks fine to me, go ahead now' },
    { text: 'sounds good, carry on with that' },
    { text: 'const x = () => { if (a) { return b; } }; // never skip this check' },
  ];
  const picked = sample(rows, 4, () => 0.5);
  assert.equal(picked.length, 4);
  assert.ok(picked.some((m) => m.text.startsWith('const x')), 'the dump stratum is represented');
});

test('isInside rejects only real parent escapes, not names that start with two dots', () => {
  const root = path.resolve('repo-root');
  assert.equal(isInside(path.join(root, '..gold'), root), true);
  assert.equal(isInside(path.join(root, 'sub', 'x'), root), true);
  assert.equal(isInside(path.join(root, '..', 'sibling'), root), false);
  assert.equal(isInside(path.join(path.dirname(root), '..gold'), root), false);
});

test('extractor refuses an output path that reaches the repo through a symlink', (t) => {
  const repo = path.resolve(path.dirname(EXTRACT), '..', '..');
  const base = scratch(t, 'amrx-link-');
  const link = path.join(base, 'link');
  try {
    fs.symlinkSync(repo, link, 'junction');
  } catch {
    t.skip('cannot create a symlink or junction here');
    return;
  }
  const target = path.join(link, 'cli', 'bench', 'fixtures', 'private-gold');
  const r = spawnSync(process.execPath, [EXTRACT, '--out', target], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /inside the repository/);
  assert.ok(!fs.existsSync(path.join(repo, 'cli', 'bench', 'fixtures', 'private-gold')));
});

test('extractor protects LABELING.md and meta.json too, and rejects a missing --memory', (t) => {
  const w = world(t, MSGS);
  const { out, go } = extract(t, w, ['--days', '7']);
  fs.writeFileSync(path.join(out, 'LABELING.md'), 'my notes');
  const r = go();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /refusing to overwrite/);
  assert.equal(fs.readFileSync(path.join(out, 'LABELING.md'), 'utf8'), 'my notes');

  const missing = extract(t, w, ['--days', '7', '--memory', path.join(out, 'nope')]);
  const m = missing.go();
  assert.equal(m.status, 1);
  assert.match(m.stderr, /--memory directory not found/);
  assert.deepEqual(fs.readdirSync(missing.out), []);
});

test('corpus ages read legacy bare dates and an underscore scope survives rendering', (t) => {
  const home = scratch(t, 'amrx-legacy-');
  fs.mkdirSync(path.join(home, 'projects'), { recursive: true });
  fs.writeFileSync(
    path.join(home, 'projects', '_demo.md'),
    '- legacy dated note about caches [2026-12-06; kind: preference; id: abcd]'
  );
  const now = Date.parse('2026-12-10T00:00:00Z');
  const { rows } = corpusRows(home, now);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ageDays, 4);
  assert.equal(rows[0].scope, '_demo');
  assert.doesNotThrow(() => renderCorpus(rows, now));
});
