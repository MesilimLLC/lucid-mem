import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { run, tmpdir, git, read } from './helpers.mjs';

const seeded = () => {
  const home = tmpdir();
  run(['ensure'], { amrHome: home });
  return home;
};

const commitAll = (home, msg = 'test fixture') =>
  git(home, [
    '-c', 'user.email=test@lucid-mem.dev',
    '-c', 'user.name=amr-test',
    'commit', '-q', '-am', msg,
  ]);

const NOTE_BODY = [
  '---',
  'title: hand-written note',
  'created: 2026-01-01',
  'updated: 2026-01-01',
  '---',
  '',
  '## Diagnosis',
  '- first we checked the GPU',
  '- first we checked the GPU',
  '- the partitioner looped [added: 2000-01-01; expires: 2000-01-02]',
  '',
].join('\n');

// A hand-written note must survive every maintenance command untouched:
// files under notes/ hold no entries (docs/notes-design.md, phase 1).
test('bullets inside notes/ are not entries: ids, index and dream leave them alone', () => {
  const home = seeded();
  run(['add', 'an ordinary entry so the repo is not empty'], { amrHome: home });
  const note = path.join(home, 'notes', 'x.md');
  fs.mkdirSync(path.dirname(note), { recursive: true });
  fs.writeFileSync(note, NOTE_BODY);
  git(home, ['add', 'notes/x.md']);
  commitAll(home);

  assert.equal(run(['ids'], { amrHome: home }).status, 0);
  assert.equal(read(note), NOTE_BODY);

  assert.equal(run(['index'], { amrHome: home }).status, 0);
  const d = run(['dream', '--fix'], { amrHome: home });
  assert.equal(d.status, 0, d.stderr);
  assert.equal(read(note), NOTE_BODY);
  assert.doesNotMatch(read(path.join(home, 'MEMORY.md')), /\[\[notes\/x\]\]/);

  // Still findable: search greps the whole tree.
  assert.match(run(['search', 'partitioner'], { amrHome: home }).stdout, /notes\/x\.md/);
});
