import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { tmpdir } from './helpers.mjs';
import { main, suggest } from '../bench/label.mjs';

const scratch = (t) => {
  const d = tmpdir('amrl-');
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

function gold(t) {
  const d = scratch(t);
  const rows = [
    { id: 'g001', text: 'we always use tabs in this repo', durable: null, covered: null },
    { id: 'g002', text: 'looks good, ship it', durable: null, covered: null },
    { id: 'g003', text: 'never edit the generated folder', durable: null, covered: null },
  ];
  fs.writeFileSync(path.join(d, 'messages.candidates.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  fs.writeFileSync(path.join(d, 'corpus.jsonl'), JSON.stringify({ id: 'a101', text: 'prefers tabs over spaces' }) + '\n');
  return d;
}

const feed = (...lines) => Readable.from(lines.map((l) => `${l}\n`));
const run = (d, lines, extra = []) => main([d, ...extra], { input: feed(...lines), out: () => {} });
const labeled = (d) => fs.readFileSync(path.join(d, 'messages.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('labels a full set and writes runner-ready rows', async (t) => {
  const d = gold(t);
  const r = await run(d, ['y', 'y', 'n', 'y', 'n']);
  assert.deepEqual([r.labeled, r.total, r.left, r.durable], [3, 3, 0, 2]);
  const rows = labeled(d);
  assert.deepEqual(rows.map((x) => [x.durable, x.covered]), [[true, true], [false, undefined], [true, false]]);
});

test('quit saves progress and a rerun resumes at the first unlabeled row', async (t) => {
  const d = gold(t);
  const first = await run(d, ['n', 'q']);
  assert.equal(first.labeled, 1);
  const second = await run(d, ['n', 'n']);
  assert.equal(second.labeled, 3);
  assert.equal(labeled(d).length, 3);
});

test('back undoes the last answer, skip defers a row, bad keys re-prompt', async (t) => {
  const d = gold(t);
  const r = await run(d, ['zzz', 's', 'n', 'b', 'y', 'n', 'n', 'n']);
  assert.equal(r.labeled, 3);
  const rows = labeled(d);
  assert.equal(rows.find((x) => x.id === 'g002').durable, true);
  assert.equal(rows.find((x) => x.id === 'g002').covered, false);
});

test('an end of input with only skipped rows left terminates', async (t) => {
  const d = gold(t);
  const r = await run(d, ['s', 's', 's', 's', 's', 's']);
  assert.equal(r.labeled, 0);
});

test('refuses to overwrite a messages.jsonl it did not write', async (t) => {
  const d = gold(t);
  fs.writeFileSync(path.join(d, 'messages.jsonl'), 'HAND LABELED\n');
  await assert.rejects(run(d, ['q']), /refusing to overwrite/);
  assert.equal(fs.readFileSync(path.join(d, 'messages.jsonl'), 'utf8'), 'HAND LABELED\n');
  await run(d, ['q'], ['--force']);
});

test('suggest ranks by shared words and drops zero overlap', () => {
  const corpus = [{ text: 'prefers tabs over spaces' }, { text: 'unrelated fonts note' }];
  assert.deepEqual(suggest('we always use tabs here', corpus).map((c) => c.text), ['prefers tabs over spaces']);
});

test('missing candidates file gives a clear error', async (t) => {
  await assert.rejects(main([scratch(t)], { input: feed('q'), out: () => {} }), /run bench\/extract\.mjs first/);
});
