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
  // A referring entry, so dream --fix doesn't archive it as an orphan (phase 3).
  const id = run(['add', 'entry that points at the hand-written note'], { amrHome: home }).stdout.match(/\[id ([0-9a-f]{4})\]/)[1];
  assert.equal(run(['note', 'attach', id, 'x'], { amrHome: home }).status, 0);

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

// --- phase 2: note: key, add --note, lucid note, rendering --------------------

const idOf = (r) => r.stdout.match(/\[id ([0-9a-f]{4})\]/)?.[1];
const RULE =
  'When the TensorRT EP hangs on int8 graphs, cap trt_max_partition_iterations, because the partitioning search loops';
const BODY = '## Symptom\nOne core at 100%, GPU idle, RSS climbing.\n\n## Fix\nCap the iterations.\n';
const memLine = (home, id) =>
  read(path.join(home, 'MEMORY.md')).split('\n').find((l) => l.includes(`id: ${id}`));
const noteFile = (home, slug = 'trt') => path.join(home, 'notes', `${slug}.md`);

const addWithNote = (home, extra = [], text = RULE, slug = 'trt') =>
  run(['add', text, '--kind', 'pitfall', '--note', slug, '--body', '-', ...extra], { amrHome: home, input: BODY });

test('add --note writes the entry and the note in one commit; the entry is durable', () => {
  const home = seeded();
  const a = addWithNote(home);
  assert.equal(a.status, 0, a.stderr);
  assert.match(a.stdout, /note: created notes\/trt\.md/);
  const id = idOf(a);
  const line = memLine(home, id);
  assert.match(line, /note: notes\/trt; id: /);
  assert.doesNotMatch(line, /expires:/);
  const note = read(noteFile(home));
  assert.match(note, /^---\ntitle: When the TensorRT EP/);
  assert.match(note, /^updated: \d{4}-\d{2}-\d{2}$/m);
  assert.match(note, /One core at 100%/);
  const files = git(home, ['show', '--name-only', '--format=', 'HEAD']).split('\n');
  assert.deepEqual(files.sort(), ['MEMORY.md', 'notes/trt.md']);

  // --ttl still applies when given.
  const b = addWithNote(home, ['--ttl', '14', '--new'], 'A different rule about ONNX graph partitioning limits', 'other');
  assert.equal(b.status, 0, b.stderr);
  assert.match(memLine(home, idOf(b)), /expires: /);
});

test('a second add --note with the same name attaches the note unchanged', () => {
  const home = seeded();
  addWithNote(home);
  const before = read(noteFile(home));
  const b = run(['add', 'Another rule that shares the trt note about engines', '--note', 'trt', '--body', '-'], {
    amrHome: home,
    input: 'replacement body that must not be saved',
  });
  assert.equal(b.status, 0, b.stderr);
  assert.match(b.stdout, /attached existing notes\/trt\.md/);
  assert.match(b.stderr, /body given was not saved/);
  assert.equal(read(noteFile(home)), before);
  // Without a body, attaching to a missing note is refused.
  const c = run(['add', 'Rule pointing at a note nobody wrote yet', '--note', 'missing'], { amrHome: home });
  assert.notEqual(c.status, 0);
  assert.match(c.stderr, /does not exist/);
});

test('bad note names and secret-shaped bodies are refused', () => {
  const home = seeded();
  for (const bad of ['../x', 'X', 'a/b', '-x']) {
    const r = run(['add', `rule for bad slug ${bad}`, '--note', bad, '--body', '-'], { amrHome: home, input: BODY });
    assert.notEqual(r.status, 0, `accepted ${bad}`);
  }
  const secret = 'token sk-abcdefghijklmnopqrstuvwxyz0123';
  const s = run(['add', 'rule with a leaky note body', '--note', 'leak', '--body', '-'], { amrHome: home, input: secret });
  assert.notEqual(s.status, 0);
  assert.equal(read(noteFile(home, 'leak')), null);
  const ok = run(['add', 'rule with a leaky note body', '--note', 'leak', '--body', '-', '--allow-secret'], {
    amrHome: home,
    input: secret,
  });
  assert.equal(ok.status, 0, ok.stderr);
  // A body without --note is an error.
  const nb = run(['add', 'rule with an orphan body flag', '--body', '-'], { amrHome: home, input: BODY });
  assert.notEqual(nb.status, 0);
});

test('context shows the note command, also when the entry is clipped', () => {
  const home = seeded();
  const id = idOf(addWithNote(home));
  assert.match(run(['context', '--full'], { amrHome: home }).stdout, new RegExp(`\\(note: \`lucid note ${id}\`\\)`));
  const long = `${'Very long rule text that has to be clipped by the ranker. '.repeat(8)}end`;
  const id2 = idOf(run(['add', long, '--note', 'long', '--body', '-'], { amrHome: home, input: BODY }));
  const tight = run(['context', '--budget', '200'], { amrHome: home }).stdout;
  assert.match(tight, new RegExp(`…\\s*\\(note: \`lucid note ${id2}\`\\)`));
});

test('lucid note shows by id or name, lists, and note set replaces the body', () => {
  const home = seeded();
  const id = idOf(addWithNote(home));
  for (const key of [id, 'trt']) {
    const r = run(['note', key], { amrHome: home });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /notes\/trt\.md/);
    assert.match(r.stdout, /One core at 100%/);
    assert.match(r.stdout, new RegExp(`referenced by: ${id}`));
  }
  assert.match(run(['note', '--list'], { amrHome: home }).stdout, new RegExp(`^trt .*entries: ${id}`, 'm'));

  const note = noteFile(home);
  fs.writeFileSync(note, read(note).replace(/^(created|updated): .*$/gm, '$1: 2020-01-01'));
  commitAll(home);
  const s = run(['note', 'set', id, '--body', '-'], { amrHome: home, input: 'applies_to: nothing\n\nnew diagnosis text\n' });
  assert.equal(s.status, 0, s.stderr);
  const after = read(note);
  assert.match(after, /new diagnosis text/);
  assert.doesNotMatch(after, /One core at 100%/);
  assert.match(after, /^created: 2020-01-01$/m);
  assert.doesNotMatch(after, /^updated: 2020-01-01$/m);
});

test('note attach / detach link an existing entry to a note', () => {
  const home = seeded();
  addWithNote(home);
  const b = run(['add', 'plain rule about kernels that later gets a note'], { amrHome: home });
  const id = idOf(b);
  assert.equal(run(['note', 'attach', id, 'trt'], { amrHome: home }).status, 0);
  assert.match(memLine(home, id), /note: notes\/trt; id: /);
  assert.notEqual(run(['note', 'attach', id, 'nope'], { amrHome: home }).status, 0);
  assert.equal(run(['note', 'detach', id], { amrHome: home }).status, 0);
  assert.doesNotMatch(memLine(home, id), /note:/);
});

test('update keeps note:, supersede carries it, --no-note drops it', () => {
  const home = seeded();
  const id = idOf(addWithNote(home));
  run(['update', id, `${RULE} (confirmed on 10.x)`], { amrHome: home });
  assert.match(memLine(home, id), /note: notes\/trt/);

  const s = run(['supersede', id, 'Cap trt_max_partition_iterations at 100 for int8 graphs, because partitioning loops'], { amrHome: home });
  assert.equal(s.status, 0, s.stderr);
  const id2 = s.stdout.match(/→ ([0-9a-f]{4})/)[1];
  assert.match(memLine(home, id2), /note: notes\/trt/);

  const s2 = run(['supersede', id2, 'Partitioning is fixed in ORT 1.23; no cap needed', '--no-note'], { amrHome: home });
  assert.equal(s2.status, 0, s2.stderr);
  const id3 = s2.stdout.match(/→ ([0-9a-f]{4})/)[1];
  assert.doesNotMatch(memLine(home, id3), /note:/);
});

// --- phase 3: dream reports and fixes ---------------------------------------

test('dream archives a note whose only entry expired; note attach restores it', () => {
  const home = seeded();
  const id = idOf(addWithNote(home, ['--ttl', '30']));
  const mem = path.join(home, 'MEMORY.md');
  fs.writeFileSync(mem, read(mem).replace(/expires: [0-9-]+/, 'expires: 2020-01-01'));
  commitAll(home);

  const r = run(['dream'], { amrHome: home });
  assert.match(r.stdout, /orphan notes\s*: 1/);
  const d = run(['dream', '--fix'], { amrHome: home });
  assert.equal(d.status, 0, d.stderr);
  assert.match(d.stdout, /archived 1 orphan note/);
  assert.equal(read(noteFile(home)), null);
  const arch = path.join(home, 'archive', 'notes', 'trt.md');
  assert.match(read(arch), /^archived: \d{4}-\d{2}-\d{2}$/m);
  assert.equal(git(home, ['status', '--porcelain']), '');
  assert.match(run(['search', 'RSS climbing'], { amrHome: home }).stdout, /archive\/notes\/trt\.md/);

  const b = run(['add', 'a new rule that needs the old trt reasoning back'], { amrHome: home });
  const at = run(['note', 'attach', idOf(b), 'trt'], { amrHome: home });
  assert.equal(at.status, 0, at.stderr);
  assert.match(at.stdout, /restored from archive/);
  assert.match(read(noteFile(home)), /RSS climbing/);
  assert.doesNotMatch(read(noteFile(home)), /^archived:/m);
  assert.equal(read(arch), null);
  assert.ok(id);
});

test('dream strips a pointer to a missing note and reports old notes without touching them', () => {
  const home = seeded();
  const id = idOf(addWithNote(home));
  const id2 = idOf(addWithNote(home, ['--new'], 'A second rule about stale reasoning in engine builds', 'old'));
  fs.rmSync(noteFile(home));
  const old = noteFile(home, 'old');
  fs.writeFileSync(old, read(old).replace(/^(created|updated): .*$/gm, '$1: 2020-01-01'));
  git(home, ['add', '-A']);
  commitAll(home);

  const r = run(['dream'], { amrHome: home });
  assert.match(r.stdout, /dangling note refs : 1/);
  assert.match(r.stdout, new RegExp(`notes to review\\s*: 1[\\s\\S]*notes/old\\.md \\(updated 2020-01-01; entries: ${id2}\\)`));
  const before = read(old);
  const d = run(['dream', '--fix'], { amrHome: home });
  assert.equal(d.status, 0, d.stderr);
  assert.match(d.stdout, /removed 1 pointer/);
  assert.doesNotMatch(memLine(home, id), /note:/);
  assert.equal(read(old), before);
});

test('dream --fix keeps the note of an expired entry it renews because it was recently used', () => {
  const home = seeded();
  const id = idOf(addWithNote(home, ['--ttl', '30']));
  const mem = path.join(home, 'MEMORY.md');
  fs.writeFileSync(mem, read(mem).replace(/expires: [0-9-]+/, 'expires: 2020-01-01'));
  commitAll(home);
  assert.equal(run(['used', id], { amrHome: home }).status, 0);
  const d = run(['dream', '--fix'], { amrHome: home });
  assert.equal(d.status, 0, d.stderr);
  assert.match(d.stdout, /renewed 1 expired entry/);
  assert.doesNotMatch(d.stdout, /archived \d+ orphan note/);
  assert.match(read(noteFile(home)), /RSS climbing/);
  assert.match(memLine(home, id), /note: notes\/trt/);
});

// --- review fixes -----------------------------------------------------------

test('note names that are note subcommands are refused', () => {
  const home = seeded();
  for (const name of ['set', 'attach', 'detach']) {
    const r = run(['add', `rule naming a note ${name}`, '--note', name, '--body', '-'], { amrHome: home, input: BODY });
    assert.notEqual(r.status, 0, `accepted ${name}`);
    assert.match(r.stderr, /subcommand/);
  }
});

test('note set renews the expiry in the meta, never an expires: in the prose', () => {
  const home = seeded();
  const text = 'When logs show expires: 2000-01-01 for tokens, check the clock skew first';
  const id = idOf(addWithNote(home, ['--ttl', '30'], text));
  const mem = path.join(home, 'MEMORY.md');
  fs.writeFileSync(mem, read(mem).replace(/expires: (?!2000)[0-9-]+/, 'expires: 2020-01-01'));
  commitAll(home);
  assert.equal(run(['note', 'set', id, '--body', '-'], { amrHome: home, input: 'new body\n' }).status, 0);
  const line = memLine(home, id);
  assert.ok(line.includes('show expires: 2000-01-01 for tokens'), line);
  assert.doesNotMatch(line, /expires: 2020-01-01/);
});

test('add --file refuses notes/ paths', () => {
  const home = seeded();
  for (const f of ['notes/x', 'archive/notes/x']) {
    const r = run(['add', 'entry aimed at a note file', '--file', f], { amrHome: home });
    assert.notEqual(r.status, 0, f);
    assert.match(r.stderr, /is a note/);
  }
});

test('note bodies keep an indented first line; quoted dates are not stale', () => {
  const home = seeded();
  const id = idOf(run(['add', 'rule with an indented note body', '--note', 'ind', '--body', '-'], { amrHome: home, input: '\n\n    code line\nrest\n' }));
  assert.match(read(noteFile(home, 'ind')), /\n\n    code line\nrest\n$/);
  const f = noteFile(home, 'ind');
  fs.writeFileSync(f, read(f).replace(/^updated: (.*)$/m, 'updated: "$1"'));
  commitAll(home);
  assert.doesNotMatch(run(['dream'], { amrHome: home }).stdout, /notes to review/);
  assert.ok(id);
});

test('supersede carries only a real note: field; dedupe keeps a copy that has a note', () => {
  const home = seeded();
  const v = run(['add', 'rule whose verify mentions a note', '--verify', 'grep note: x log'], { amrHome: home });
  const s = run(['supersede', idOf(v), 'replacement rule without any note pointer'], { amrHome: home });
  const id2 = s.stdout.match(/→ ([0-9a-f]{4})/)[1];
  assert.doesNotMatch(memLine(home, id2), /; note:/);

  const text = 'Duplicated rule where only one copy carries a note pointer';
  addWithNote(home, ['--new', '--file', 'topic'], text);
  const mem = path.join(home, 'MEMORY.md');
  fs.writeFileSync(mem, read(mem).replace('# Memory\n', `# Memory\n- ${text} [added: 2026-01-01]\n`));
  commitAll(home);
  assert.equal(run(['dream', '--fix'], { amrHome: home }).status, 0);
  assert.match(read(path.join(home, 'topic.md')), /note: notes\/trt/);
  assert.ok(read(noteFile(home)));
});

test('dream --fix does not overwrite an archived note of the same name', () => {
  const home = seeded();
  fs.mkdirSync(path.join(home, 'archive', 'notes'), { recursive: true });
  fs.writeFileSync(path.join(home, 'archive', 'notes', 'trt.md'), '---\ntitle: older\narchived: 2025-01-01\n---\n\nolder body\n');
  fs.mkdirSync(path.join(home, 'notes'), { recursive: true });
  fs.writeFileSync(noteFile(home), '---\ntitle: newer\n---\n\nnewer body\n');
  git(home, ['add', '-A']);
  commitAll(home);
  const d = run(['dream', '--fix'], { amrHome: home });
  assert.equal(d.status, 0, d.stderr);
  assert.match(d.stdout, /already exists/);
  assert.match(read(path.join(home, 'archive', 'notes', 'trt.md')), /older body/);
  assert.match(read(noteFile(home)), /newer body/);
});

test('a note named list is readable by name; a state entry with a note still expires', () => {
  const home = seeded();
  const a = run(['add', 'rule with a note called list', '--note', 'list', '--body', '-'], { amrHome: home, input: BODY });
  assert.equal(a.status, 0, a.stderr);
  assert.match(run(['note', 'list'], { amrHome: home }).stdout, /notes\/list\.md/);
  const s = run(['add', 'PR 12 waits on review', '--kind', 'state', '--note', 'pr', '--body', '-'], { amrHome: home, input: BODY });
  assert.match(memLine(home, idOf(s)), /expires: /);
});

test('an archived copy never removes a live entry; renewal keeps a prose date', () => {
  const home = seeded();
  const text = 'Live rule that also sits in the archive with the same words';
  const a = run(['add', text, '--file', 'topic'], { amrHome: home });
  fs.mkdirSync(path.join(home, 'archive'), { recursive: true });
  fs.writeFileSync(path.join(home, 'archive', 'old.md'), `# Old\n- ${text} [added: 2020-01-01]\n`);
  git(home, ['add', '-A']);
  commitAll(home);
  assert.equal(run(['dream', '--fix'], { amrHome: home }).status, 0);
  assert.ok(read(path.join(home, 'topic.md')).includes(text));
  assert.ok(idOf(a));

  const id = idOf(addWithNote(home, ['--ttl', '30', '--new'], 'When logs show expires: 2000-01-01 then check [[clock]] skew'));
  const mem = path.join(home, 'MEMORY.md');
  fs.writeFileSync(mem, read(mem).replace(/; expires: [0-9-]+/, '; expires: 2020-01-01'));
  commitAll(home);
  run(['used', id], { amrHome: home });
  assert.equal(run(['dream', '--fix'], { amrHome: home }).status, 0);
  const line = memLine(home, id);
  assert.ok(line.includes('show expires: 2000-01-01 then'), line);
  assert.doesNotMatch(line, /; expires: 2020-01-01/);
  assert.ok(read(noteFile(home)));
});

test('notes/<name> selects a note by name even when the name is an entry id', () => {
  const home = seeded();
  const id = idOf(run(['add', 'plain entry whose id will be reused as a note name'], { amrHome: home }));
  const r = run(['add', 'rule whose note is named like an id', '--note', id, '--body', '-'], { amrHome: home, input: 'named body\n' });
  assert.equal(r.status, 0, r.stderr);
  assert.notEqual(run(['note', id], { amrHome: home }).status, 0);
  assert.match(run(['note', `notes/${id}`], { amrHome: home }).stdout, /named body/);
});

test('the note hint is charged against the context budget', async () => {
  const { pickWithinBudget } = await import('../lib/rank.mjs');
  const { renderEntry } = await import('../lib/core.mjs');
  const line = '- short noted rule [added: 2026-12-01; note: notes/x; id: abcd]';
  const rendered = renderEntry(line, null);
  assert.ok(rendered.length > line.length, rendered);
  assert.equal(pickWithinBudget([line], 5, 10_000, {}, () => false).chars, rendered.length);
});

test('add --file Notes/x is refused on any filesystem', async () => {
  const home = seeded();
  const r = run(['add', 'entry aimed at a note via case', '--file', 'Notes/x'], { amrHome: home });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /is a note/);
});

test('dream does not report copies with different note pointers as exact duplicates', () => {
  const home = seeded();
  const text = 'Duplicated rule where only one copy carries a note pointer';
  addWithNote(home, ['--new', '--file', 'topic'], text);
  const mem = path.join(home, 'MEMORY.md');
  fs.writeFileSync(mem, read(mem).replace('# Memory\n', `# Memory\n- ${text} [added: 2026-01-01]\n`));
  commitAll(home);
  assert.match(run(['dream'], { amrHome: home }).stdout, /exact duplicates\s*: 0/);
});

test('dream --fix dedupes copies that become identical once a dangling pointer is stripped', () => {
  const home = seeded();
  const text = 'Rule saved twice, once pointing at a note that was deleted';
  addWithNote(home, ['--new', '--file', 'topic'], text);
  fs.rmSync(noteFile(home));
  const topic = path.join(home, 'topic.md');
  const noted = read(topic).split('\n').find((l) => l.includes(text));
  fs.writeFileSync(topic, `${read(topic)}${noted.replace(/note: notes\/trt; id: [0-9a-f]+/, 'id: beef')}\n`);
  git(home, ['add', '-A']);
  commitAll(home);
  assert.equal(run(['dream', '--fix'], { amrHome: home }).status, 0);
  assert.equal(read(topic).split('\n').filter((l) => l.includes(text)).length, 1);
});

test('a date inside a verify: command is not an expiry; dream keeps the entry', () => {
  const home = seeded();
  const r = run(['add', 'rule whose verify command mentions an old date', '--durable', '--verify', "grep 'expires: 2000-01-01' app.log"], { amrHome: home });
  assert.equal(r.status, 0, r.stderr);
  const id = idOf(r);
  assert.equal(run(['dream', '--fix'], { amrHome: home }).status, 0);
  assert.ok(memLine(home, id), 'entry was dropped');
});

test('a failed add leaves no note or entry behind, and a retry saves cleanly', () => {
  const home = seeded();
  const text = 'rule that cannot be saved with an absurd ttl';
  const bad = run(['add', text, '--note', 'ttlfail', '--body', '-', '--ttl', '999999999'], { amrHome: home, input: BODY });
  assert.notEqual(bad.status, 0);
  assert.equal(read(noteFile(home, 'ttlfail')), null);
  assert.doesNotMatch(read(path.join(home, 'MEMORY.md')), /absurd ttl/);
  const ok = run(['add', text, '--note', 'ttlfail', '--body', '-'], { amrHome: home, input: BODY });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(git(home, ['show', '--name-only', '--format=', 'HEAD']), /notes\/ttlfail\.md/);
});

test('attaching to a tracked note does not commit unrelated edits to it', () => {
  const home = seeded();
  addWithNote(home);
  fs.appendFileSync(noteFile(home), 'unrelated local edit\n');
  const b = run(['add', 'another rule that attaches to the same trt note', '--note', 'trt'], { amrHome: home });
  assert.equal(b.status, 0, b.stderr);
  assert.doesNotMatch(git(home, ['show', '--name-only', '--format=', 'HEAD']), /notes\/trt\.md/);
  assert.match(git(home, ['status', '--porcelain']), /notes\/trt\.md/);
});

test('add --note refuses a git-ignored note before writing anything', () => {
  const home = seeded();
  fs.writeFileSync(path.join(home, '.gitignore'), 'notes/\n');
  git(home, ['add', '-A']);
  commitAll(home);
  const before = git(home, ['rev-parse', 'HEAD']);
  const r = run(['add', 'rule whose note would be ignored by git', '--note', 'ign', '--body', '-'], { amrHome: home, input: BODY });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /git-ignored/);
  assert.equal(git(home, ['rev-parse', 'HEAD']), before);
  assert.equal(read(noteFile(home, 'ign')), null);
  assert.doesNotMatch(read(path.join(home, 'MEMORY.md')), /would be ignored/);
});
