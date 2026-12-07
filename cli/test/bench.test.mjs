import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runAll, runContext, loadFixtures, renderCorpus } from '../bench/lib.mjs';
import { tmpdir } from './helpers.mjs';

const SYNTHETIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bench', 'fixtures', 'synthetic');

// These numbers pin the shipped scorers on the synthetic seed set. A change
// to isDurable, covered, scoreEntry/pickWithinBudget or findRecall shows up
// here as a diff: update the expectation deliberately, with the reason, when
// the movement is intended. The set is small and invented, so these are
// regression pins, not accuracy claims.
test('synthetic benchmark metrics are pinned', () => {
  const r = runAll(SYNTHETIC);

  const f = r.flagger.production;
  assert.deepEqual([f.tp, f.fp, f.fn, f.precision, f.recall, f.f1], [15, 5, 3, 0.75, 0.833, 0.789]);
  assert.deepEqual(r.flagger.production.wrong.map((w) => w.id), ['m14', 'm15', 'm16', 'm17', 'm18', 'm19', 'm20', 'm21']);

  const m = r.matcher.production;
  assert.deepEqual([m.tp, m.fp, m.fn, m.tn], [7, 3, 0, 8]);
  assert.deepEqual(
    Object.fromEntries(Object.entries(r.matcher.baselines).map(([k, v]) => [k, [v.tp, v.fp, v.fn, v.tn]])),
    { 'never-covered': [0, 0, 7, 11], 'verbatim-4-words-only': [4, 0, 3, 11] }
  );

  const c = r.context.production;
  assert.deepEqual([c.hitRate, c.entryRecall, c.mrr, c.failed], [0.929, 0.929, 0.761, ['c12']]);
  assert.equal(r.context.baselines['newest-first'].hitRate, 0.071);
  assert.equal(r.context.baselines['kind+recency-no-signal'].hitRate, 0.214);

  const rc = r.recall.production;
  assert.deepEqual([rc.hitAt2, rc.falseFireRate, rc.precision, rc.missed, rc.noisy], [0.667, 0, 0.8, ['r05', 'r06'], []]);
  const naive = r.recall.baselines['keyword-overlap-no-gates'];
  assert.deepEqual([naive.hitAt2, naive.falseFireRate, naive.precision], [1, 1, 0.231]);
});

test('production beats every baseline on the metric each baseline stands for', () => {
  const r = runAll(SYNTHETIC);
  for (const b of Object.values(r.flagger.baselines)) assert.ok(r.flagger.production.f1 > b.f1);
  for (const b of Object.values(r.context.baselines)) assert.ok(r.context.production.hitRate > b.hitRate);
  // Silence is a design goal: the gated recall must be quieter than the naive one.
  assert.ok(r.recall.production.falseFireRate < r.recall.baselines['keyword-overlap-no-gates'].falseFireRate);
});

test('results do not drift with the wall clock', () => {
  const real = Date.now;
  try {
    const a = JSON.stringify(runAll(SYNTHETIC));
    Date.now = () => real() + 400 * 864e5; // a year from now
    assert.equal(JSON.stringify(runAll(SYNTHETIC)), a);
  } finally {
    Date.now = real;
  }
});

test('fixture corpus renders as real entry lines with fixed-date ages', () => {
  const fx = loadFixtures(SYNTHETIC);
  const lines = renderCorpus(fx.corpus, fx.now).map((e) => e.line);
  const a101 = lines.find((l) => l.includes('id: a101'));
  assert.match(a101, /^- When a migration fails .* \[added: 2026-11-19; kind: pitfall; id: a101\]$/);
  assert.ok(lines.some((l) => /project: demo-app; id: a201\]$/.test(l)));
  assert.ok(!fx.corpus.some((e) => 'expires' in e), 'fixtures must not use expires: it would decay with the real clock');
});

// A temp dir the test removes when it ends, pass or fail.
const scratch = (t, prefix) => {
  const dir = tmpdir(prefix);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const RUN = path.join(path.dirname(SYNTHETIC), '..', 'run.mjs');
const runCli = (t, args) =>
  spawnSync(process.execPath, [RUN, ...args], { cwd: scratch(t, 'amrbench-cwd-'), encoding: 'utf8' });

test('a gold directory with only some files scores only those parts', (t) => {
  const dir = scratch(t, 'amrbench-gold-');
  fs.writeFileSync(
    path.join(dir, 'messages.jsonl'),
    [
      JSON.stringify({ id: 'g1', text: 'we always use tabs', durable: true, covered: false }),
      JSON.stringify({ id: 'g2', text: 'looks good', durable: false }),
    ].join('\n') + '\n'
  );
  const r = runAll(dir);
  assert.deepEqual([r.flagger.n, r.flagger.production.tp, r.flagger.production.fp], [2, 1, 0]);
  assert.equal(r.matcher, undefined);
  assert.equal(r.context, undefined);
  assert.equal(r.recall, undefined);
});

test('malformed fixture lines name the file and line', (t) => {
  const dir = scratch(t, 'amrbench-bad-');
  fs.writeFileSync(path.join(dir, 'messages.jsonl'), '{"id":"x"}\n{oops\n');
  assert.throws(() => runAll(dir), /messages\.jsonl:2/);
});

test('parse errors report the raw file line, past blank and comment lines', (t) => {
  const dir = scratch(t, 'amrbench-lines-');
  fs.writeFileSync(
    path.join(dir, 'messages.jsonl'),
    ['// header comment', '', '{"id":"a","text":"x","durable":false}', '', '// another', '{oops'].join('\n') + '\n'
  );
  assert.throws(() => runAll(dir), /messages\.jsonl:6:/);
});

test('corpus text with a newline is rendered as one physical entry line', () => {
  const [e] = renderCorpus([{ id: 'a101', kind: 'fact', ageDays: 1, text: 'line one\nline two' }], Date.parse('2026-12-01T00:00:00Z'));
  assert.ok(!e.line.includes('\n'));
  assert.match(e.line, /^- line one line two \[added: 2026-11-30; kind: fact; id: a101\]$/);
});

test('an "id:" inside an entry text does not hide the entry from context scoring', () => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  const rendered = renderCorpus(
    [
      { id: 'a101', kind: 'pitfall', ageDays: 1, text: 'If error id: deadbeef occurs, retry the request.' },
      { id: 'a102', kind: 'fact', ageDays: 1, text: 'Unrelated note about fonts.' },
    ],
    now
  );
  const r = runContext([{ id: 'c1', signal: 'error deadbeef retry request', expect: ['a101'] }], rendered, now, { budget: 400 });
  assert.equal(r.production.hitRate, 1);
});

test('corpus scope and id values that could escape the temp home are rejected', () => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  const row = (extra) => [{ id: 'a101', kind: 'fact', ageDays: 1, text: 'x', ...extra }];
  assert.throws(() => renderCorpus(row({ scope: '../../victim' }), now), /plain name/);
  assert.throws(() => renderCorpus(row({ scope: 'a/b' }), now), /plain name/);
  assert.throws(() => renderCorpus(row({ scope: '..' }), now), /plain name/);
  assert.throws(() => renderCorpus(row({ id: 'zz' }), now), /hex/);
  assert.doesNotThrow(() => renderCorpus(row({ scope: 'demo-app_2' }), now));
});

test('--gold without a path fails fast instead of benching the cwd', (t) => {
  const r = runCli(t, ['--gold']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--gold requires a directory path/);
  assert.equal(r.stdout, '');
});

test('--gold pointing at a missing directory fails instead of scoring nothing', (t) => {
  const r = runCli(t, ['--gold', path.join(os.tmpdir(), 'amrbench-does-not-exist-xyz'), '--json']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /fixture directory not found/);
  assert.equal(r.stdout, '');
});

test('--budget rejects missing, non-numeric and non-positive operands, keeps valid ones', (t) => {
  for (const bad of [['--budget'], ['--budget', 'nope'], ['--budget', '0'], ['--budget', '-5']]) {
    const r = runCli(t, bad);
    assert.equal(r.status, 1, bad.join(' '));
    assert.match(r.stderr, /--budget requires a positive number/);
  }
  const ok = runCli(t, ['--budget', '500', '--json']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).context.budget, 500);
});
