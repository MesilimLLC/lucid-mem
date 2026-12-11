// Long-form notes (docs/notes-design.md). A note is a Markdown file under
// notes/<slug>.md holding the reasoning behind one or more entries; an
// entry points at it with `note: notes/<slug>` in its trailing meta. Files
// under notes/ hold no entries: memoryFiles() never walks them.

import fs from 'node:fs';
import path from 'node:path';
import {
  addDays,
  setMetaExpires,
  commit,
  ensureRepo,
  entryKind,
  git,
  hasRemote,
  loadConfig,
  looksSecret,
  today,
  trailingMeta,
  ttlDays,
  withLock,
} from './core.mjs';
import { allLiveEntries } from './consolidate.mjs';
import { ID_RE, entryId, findById } from './ids.mjs';

const out = (s = '') => process.stdout.write(s + '\n');
const err = (s) => process.stderr.write(s + '\n');

export const NOTE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const NOTE_SOFT_CAP = 16 * 1024;

export const noteRel = (slug) => `notes/${slug}.md`;
export const archivedNoteRel = (slug) => `archive/notes/${slug}.md`;
export const notePath = (home, slug) => path.join(home, 'notes', `${slug}.md`);
export const archivedNotePath = (home, slug) =>
  path.join(home, 'archive', 'notes', `${slug}.md`);

// Default note title: the entry text, cut at a word boundary near 80 chars.
export function titleFrom(text) {
  const t = String(text).replace(/\s+/g, ' ').trim();
  if (t.length <= 80) return t;
  const cut = t.slice(0, 80);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > 40 ? cut.slice(0, sp) : cut).replace(/[,;:]$/, '')}…`;
}

// Names `lucid note` reads as subcommands; a note so named could never be shown by name.
const RESERVED_SLUGS = new Set(['set', 'attach', 'detach']);

export function checkSlug(slug) {
  if (typeof slug !== 'string' || !NOTE_SLUG_RE.test(slug)) {
    // Echo at most 40 chars of the bad input (it may come from an MCP caller).
    const shown = typeof slug === 'string' ? (slug.length > 40 ? `${slug.slice(0, 40)}…` : slug) : '';
    throw new Error(`bad note name "${shown}": use lowercase letters, digits and dashes (e.g. tensorrt-partitioning)`);
  }
  if (RESERVED_SLUGS.has(slug)) throw new Error(`"${slug}" is a lucid note subcommand; pick another note name`);
  return slug;
}

// The slug an entry points at, read only from its trailing [meta].
export const noteRef = (line) =>
  (trailingMeta(line).match(/(?:^|;)\s*note:\s*notes\/([a-z0-9][a-z0-9-]{0,63})\s*(?=;|$)/) || [])[1] ||
  null;

// Set (or, with slug null, remove) the `note:` field of an entry line.
export function setNoteMeta(line, slug) {
  const m = line.match(/\s*\[([^[\]]*)\]\s*$/);
  const body = m ? line.slice(0, m.index) : line.trimEnd();
  const fields = (m ? m[1].split(';') : [])
    .map((f) => f.trim())
    .filter((f) => f && !/^note:/.test(f));
  if (slug) {
    const at = fields.findIndex((f) => /^id:/.test(f));
    const f = `note: notes/${slug}`;
    if (at >= 0) fields.splice(at, 0, f);
    else fields.push(f);
  }
  return fields.length ? `${body} [${fields.join('; ')}]` : body;
}

// --- note files -----------------------------------------------------------

export function parseNote(text) {
  const m = String(text).match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!m) return { fm: [], body: String(text) };
  const fm = m[1]
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => {
      const i = l.indexOf(':');
      return i < 0 ? [l.trim(), ''] : [l.slice(0, i).trim(), l.slice(i + 1).trim()];
    });
  return { fm, body: String(text).slice(m[0].length) };
}

// Surrounding quotes (valid YAML) are dropped, so `updated: "2026-12-10"` compares as a date.
export const fmGet = (fm, k) => {
  const v = (fm.find(([a]) => a === k) || [])[1];
  return typeof v === 'string' ? v.replace(/^(["'])(.*)\1$/, '$2') : v;
};

export function formatNote(fm, body) {
  const head = fm.map(([k, v]) => `${k}: ${v}`).join('\n');
  // Drop leading blank lines only: an indented first line (code block, nested list) is content.
  const text = String(body).replace(/^(?:[ \t]*\r?\n)+/, '').replace(/\s*$/, '');
  return `---\n${head}\n---\n\n${text}\n`;
}

// Build a note from user input (which may carry its own frontmatter) and,
// when rewriting, the existing note's frontmatter. title, created and
// updated lead; other keys follow, input overriding existing.
export function composeNote(defaultTitle, input, existingFm = []) {
  const { fm: given, body } = parseNote(input);
  const pick = (k, dflt) => fmGet(given, k) || fmGet(existingFm, k) || dflt;
  const fm = [
    ['title', pick('title', defaultTitle)],
    ['created', pick('created', today())],
    ['updated', today()],
  ];
  const lead = new Set(['title', 'created', 'updated']);
  const rest = new Map();
  for (const [k, v] of [...existingFm, ...given]) if (!lead.has(k)) rest.set(k, v);
  return formatNote([...fm, ...rest], body);
}

// The note for slug: live first, then archived. null when neither exists.
export function readNote(home, slug) {
  for (const [abs, rel, archived] of [
    [notePath(home, slug), noteRel(slug), false],
    [archivedNotePath(home, slug), archivedNoteRel(slug), true],
  ])
    if (fs.existsSync(abs)) {
      const text = fs.readFileSync(abs, 'utf8');
      return { ...parseNote(text), text, abs, rel, archived };
    }
  return null;
}

export const listNoteSlugs = (home, dir = 'notes') => {
  const abs = path.join(home, ...dir.split('/'));
  return fs.existsSync(abs)
    ? fs
        .readdirSync(abs, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith('.md'))
        .map((e) => e.name.slice(0, -3))
        .filter((s) => NOTE_SLUG_RE.test(s))
        .sort()
    : [];
};

// Live entries (not expired, not archived) that point at slug.
export const referrers = (home, slug) =>
  allLiveEntries(home).filter((e) => noteRef(e.line) === slug);

// --- body input -----------------------------------------------------------

// The note body a command was given: an MCP string (flags.bodyText),
// `--body -` (stdin) or `--body-file <path>`. null when none was given.
export function readBody(flags) {
  if (typeof flags.bodyText === 'string') return flags.bodyText;
  const hasBody = flags.body !== undefined;
  const hasFile = flags['body-file'] !== undefined;
  if (hasBody && hasFile) throw new Error('pass --body - or --body-file <path>, not both');
  if (hasBody) {
    if (flags.body !== '-')
      throw new Error('--body takes "-" (read the note from stdin); use --body-file <path> for a file');
    return fs.readFileSync(0, 'utf8');
  }
  if (hasFile) {
    if (typeof flags['body-file'] !== 'string') throw new Error('--body-file needs a path');
    return fs.readFileSync(flags['body-file'], 'utf8');
  }
  return null;
}

export const bodyGiven = (flags) =>
  typeof flags.bodyText === 'string' || flags.body !== undefined || flags['body-file'] !== undefined;

// Refuse a secret-shaped body (unless --allow-secret); warn when large.
// Returns false when refused.
export function checkBody(body, flags) {
  if (!flags['allow-secret'] && looksSecret(body)) {
    err('refusing to save a secret-shaped note body; pass --allow-secret to override');
    process.exitCode = 1;
    return false;
  }
  const size = Buffer.byteLength(body, 'utf8');
  if (size > NOTE_SOFT_CAP)
    err(`warning: note body is ${Math.round(size / 1024)} KB; notes over ${NOTE_SOFT_CAP / 1024} KB are hard to use`);
  return true;
}

// Validation `lucid add --note` runs before taking the lock. Returns the
// body (string or null), or undefined after printing a refusal.
export function prepareAddNote(home, flags) {
  if (flags.note === undefined || flags.note === null || flags.note === false) {
    if (bodyGiven(flags)) {
      err('--body/--body-file need --note <name>');
      process.exitCode = 1;
      return undefined;
    }
    return null;
  }
  checkSlug(flags.note);
  // An ignored note can't be staged, so the entry would be committed (and pushed)
  // without its note. Refuse before anything is written.
  if (git(home, ['check-ignore', '-q', '--', noteRel(flags.note)]).code === 0) {
    err(`${noteRel(flags.note)} is git-ignored, so it can't be committed; un-ignore notes/ to use this note`);
    process.exitCode = 1;
    return undefined;
  }
  const body = readBody(flags);
  if (body !== null && !checkBody(body, flags)) return undefined;
  if (body === null && !readNote(home, flags.note)) {
    err(`note "${flags.note}" does not exist; pass --body - or --body-file <path> to create it`);
    process.exitCode = 1;
    return undefined;
  }
  return body;
}

// Under the add lock: create the note, restore an archived one, or attach
// an existing one unchanged. Returns { files, status } for the commit.
export function placeNote(home, slug, entryText, body) {
  const abs = notePath(home, slug);
  // An existing note is staged only when untracked (a leftover of a failed add,
  // which a retry must commit). Staging a tracked note would also commit any
  // unrelated edits made to it.
  if (fs.existsSync(abs)) {
    const tracked = git(home, ['ls-files', '--error-unmatch', '--', noteRel(slug)]).code === 0;
    return { files: tracked ? [] : [noteRel(slug)], status: 'attached', ignoredBody: body !== null };
  }
  const arch = archivedNotePath(home, slug);
  if (fs.existsSync(arch)) {
    restoreNote(home, slug);
    return { files: [archivedNoteRel(slug), noteRel(slug)], status: 'restored', ignoredBody: body !== null };
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const title = titleFrom(entryText);
  fs.writeFileSync(abs, composeNote(title, body ?? ''));
  return { files: [noteRel(slug)], status: 'created' };
}

export function reportPlacedNote(slug, info) {
  if (!info) return;
  if (info.status === 'created') out(`note: created ${noteRel(slug)}`);
  else {
    out(`note: attached existing ${noteRel(slug)}${info.status === 'restored' ? ' (restored from archive/notes/)' : ''}`);
    if (info.ignoredBody) err(`note "${slug}" already exists, so the body given was not saved; change it with \`lucid note set <id> --body -\``);
  }
}

// commit() returns false both on failure and when nothing changed; only
// changes left behind in these files count as a failure.
function commitFailed(home, files, msg) {
  if (commit(home, files, msg)) return null;
  // --ignored: an ignored path never shows in a plain status, and a note git
  // refused to stage is exactly that case.
  const left = git(home, ['status', '--porcelain', '--ignored', '--', ...files]).stdout.trim();
  return left ? `could not commit ${files.join(', ')}; the change is on disk but uncommitted` : null;
}

// Move archive/notes/<slug>.md back to notes/, dropping `archived:`.
function restoreNote(home, slug) {
  const arch = archivedNotePath(home, slug);
  const live = notePath(home, slug);
  fs.mkdirSync(path.dirname(live), { recursive: true });
  // Rename first (atomic), then drop `archived:` in place: a crash between
  // the two leaves one live note with a stale key, never two copies.
  fs.renameSync(arch, live);
  const { fm, body } = parseNote(fs.readFileSync(live, 'utf8'));
  fs.writeFileSync(live, formatNote(fm.filter(([k]) => k !== 'archived'), body));
}

// --- lucid note -----------------------------------------------------------

function entryAt(home, id) {
  const hit = findById(home, id);
  if (!hit) return null;
  const abs = path.join(home, hit.rel);
  const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
  return { rel: hit.rel, idx: hit.line, abs, lines, line: lines[hit.line] };
}

function pushIfRemote(home) {
  if (hasRemote(home)) git(home, ['push'], { timeout: 10000 });
}

function fail(msg) {
  err(msg);
  process.exitCode = 1;
}

// Resolve an id or slug to a slug. Ids win when both could match.
function resolveSlug(home, key) {
  // notes/<name> always means the note by name, even when <name> also
  // looks like (or is) an entry id.
  const byName = /^notes\/(.+?)(\.md)?$/.exec(key);
  if (byName) return checkSlug(byName[1]);
  if (ID_RE.test(key)) {
    const e = entryAt(home, key);
    if (e) {
      const slug = noteRef(e.line);
      if (!slug) throw new Error(`entry ${key} has no note`);
      return slug;
    }
  }
  return checkSlug(key);
}

function showNote(home, key) {
  const slug = resolveSlug(home, key);
  const note = readNote(home, slug);
  if (!note) return fail(`no note "${slug}"`);
  out(`${note.rel}${note.archived ? ' (archived)' : ''}`);
  out(note.text.trimEnd());
  const refs = referrers(home, slug).map((e) => entryId(e.line) || '(no id)');
  out('');
  out(refs.length ? `referenced by: ${refs.join(', ')}` : 'referenced by: no live entry (orphan)');
}

function listNotes(home) {
  const slugs = listNoteSlugs(home);
  const live = allLiveEntries(home);
  if (!slugs.length) out('no notes');
  for (const slug of slugs) {
    const { fm } = readNote(home, slug);
    const refs = live.filter((e) => noteRef(e.line) === slug).map((e) => entryId(e.line) || '?');
    out(
      `${slug}  ${fmGet(fm, 'title') || ''}  [updated: ${fmGet(fm, 'updated') || '?'}; ${refs.length ? `entries: ${refs.join(', ')}` : 'orphan'}]`
    );
  }
  const archived = listNoteSlugs(home, 'archive/notes').length;
  if (archived) out(`${archived} archived note(s) in archive/notes/ (lucid search finds them)`);
}

// `note set <id>`: replace the body of the entry's note, bump updated:,
// and renew the entry's expiry (rewriting the reasoning shows the rule is
// still current).
function setNote(home, id, flags) {
  if (!id || !ID_RE.test(id)) throw new Error('usage: lucid note set <id> (--body - | --body-file <path>)');
  const body = readBody(flags);
  if (body === null) throw new Error('lucid note set needs --body - or --body-file <path>');
  if (!checkBody(body, flags)) return;
  const res = withLock(home, () => {
    const e = entryAt(home, id);
    if (!e) return { error: `no entry with id ${id}` };
    const slug = noteRef(e.line);
    if (!slug) return { error: `entry ${id} has no note; use \`lucid note attach ${id} <name>\`` };
    const files = [];
    if (!fs.existsSync(notePath(home, slug)) && fs.existsSync(archivedNotePath(home, slug))) {
      restoreNote(home, slug);
      files.push(archivedNoteRel(slug));
    }
    const prev = readNote(home, slug);
    const title = titleFrom(e.line.replace(/^\s*-\s*/, '').replace(/\s*\[[^\]]*\]\s*$/, ''));
    fs.mkdirSync(path.dirname(notePath(home, slug)), { recursive: true });
    fs.writeFileSync(notePath(home, slug), composeNote(title, body, prev ? prev.fm : []));
    files.push(noteRel(slug));
    const renewed = renewExpiry(home, e.line);
    if (renewed !== e.line) {
      e.lines[e.idx] = renewed;
      fs.writeFileSync(e.abs, e.lines.join('\n'));
      files.push(e.rel);
    }
    const failed = commitFailed(home, files, `Update note ${slug}`);
    if (failed) return { error: failed };
    return { slug };
  });
  if (res.error) return fail(res.error);
  pushIfRemote(home);
  out(`updated ${noteRel(res.slug)} [entry ${id}]`);
}

function renewExpiry(home, line) {
  // The expires: field only, not text inside another field such as verify:.
  const EXPIRES = /(^|;)(\s*)expires:\s*\d{4}-\d{2}-\d{2}/;
  if (!EXPIRES.test(trailingMeta(line))) return line;
  const text = line.replace(/^\s*-\s*/, '').replace(/\s*\[[^\]]*\]\s*$/, '');
  const ttl = ttlDays(text, loadConfig(home), entryKind(line));
  // Only inside the trailing [meta]: the entry's prose may itself mention expires:.
  return setMetaExpires(line, addDays(ttl));
}

function attachNote(home, id, slug) {
  if (!id || !ID_RE.test(id) || !slug) throw new Error('usage: lucid note attach <id> <name>');
  checkSlug(slug);
  const res = withLock(home, () => {
    const e = entryAt(home, id);
    if (!e) return { error: `no entry with id ${id}` };
    const files = [];
    if (!fs.existsSync(notePath(home, slug))) {
      if (!fs.existsSync(archivedNotePath(home, slug)))
        return { error: `no note "${slug}"; create one with \`lucid note set\` after attaching, or \`lucid add ... --note ${slug} --body -\`` };
      restoreNote(home, slug);
      files.push(archivedNoteRel(slug), noteRel(slug));
    }
    e.lines[e.idx] = setNoteMeta(e.line, slug);
    fs.writeFileSync(e.abs, e.lines.join('\n'));
    files.push(e.rel);
    const failed = commitFailed(home, files, `Attach note ${slug} to ${id}`);
    if (failed) return { error: failed };
    return { restored: files.length > 1 };
  });
  if (res.error) return fail(res.error);
  pushIfRemote(home);
  out(`attached ${noteRel(slug)} to ${id}${res.restored ? ' (restored from archive/notes/)' : ''}`);
}

function detachNote(home, id) {
  if (!id || !ID_RE.test(id)) throw new Error('usage: lucid note detach <id>');
  const res = withLock(home, () => {
    const e = entryAt(home, id);
    if (!e) return { error: `no entry with id ${id}` };
    const slug = noteRef(e.line);
    if (!slug) return { error: `entry ${id} has no note` };
    e.lines[e.idx] = setNoteMeta(e.line, null);
    fs.writeFileSync(e.abs, e.lines.join('\n'));
    const failed = commitFailed(home, [e.rel], `Detach note ${slug} from ${id}`);
    if (failed) return { error: failed };
    return { slug };
  });
  if (res.error) return fail(res.error);
  pushIfRemote(home);
  out(`detached ${noteRel(res.slug)} from ${id} (lucid dream --fix archives it once no entry points to it)`);
}

export function cmdNote(pos, flags = {}) {
  const home = ensureRepo();
  if (flags.list) return listNotes(home);
  const [sub, ...args] = pos;
  if (!sub) throw new Error('usage: lucid note <id|name> | note --list | note set <id> | note attach <id> <name> | note detach <id>');
  if (sub === 'set') return setNote(home, args[0], flags);
  if (sub === 'attach') return attachNote(home, args[0], args[1]);
  if (sub === 'detach') return detachNote(home, args[0]);
  return showNote(home, sub);
}

// --- dream: note health -------------------------------------------------

// Orphans (no live entry points at them), dangling pointers (an entry
// names a note that exists neither in notes/ nor archive/notes/), and
// notes not updated in cfg.noteReviewDays (default 180) days. Age is only
// ever reported: a durable note is never archived for being old.
export function noteHealth(home, cfg = {}) {
  const live = allLiveEntries(home);
  const bySlug = new Map();
  for (const e of live) {
    const slug = noteRef(e.line);
    if (slug) bySlug.set(slug, [...(bySlug.get(slug) || []), e]);
  }
  const slugs = listNoteSlugs(home);
  const orphans = slugs.filter((s) => !bySlug.has(s));
  const dangling = [];
  for (const [slug, es] of bySlug)
    if (!fs.existsSync(notePath(home, slug)) && !fs.existsSync(archivedNotePath(home, slug)))
      for (const e of es) dangling.push({ rel: e.rel, line: e.line, slug, id: entryId(e.line) });
  const days = Number.isFinite(cfg.noteReviewDays) ? cfg.noteReviewDays : 180;
  const cutoff = addDays(-days);
  const stale = [];
  for (const slug of slugs) {
    if (!bySlug.has(slug)) continue;
    const { fm } = readNote(home, slug);
    const updated = fmGet(fm, 'updated') || fmGet(fm, 'created');
    if (updated && updated < cutoff)
      stale.push({ slug, updated, ids: bySlug.get(slug).map((e) => entryId(e.line) || '?') });
  }
  return { orphans, dangling, stale, reviewDays: days };
}

// dream --fix: archive orphan notes, strip dangling pointers. Stale notes
// are left alone.
export function archiveOrphanNotes(home, health, changed, touched) {
  let archived = 0;
  for (const slug of health.orphans) {
    const arch = archivedNotePath(home, slug);
    // Never overwrite an earlier archived note of the same name.
    if (fs.existsSync(arch)) {
      changed.push(`left ${noteRel(slug)} in place: ${archivedNoteRel(slug)} already exists`);
      continue;
    }
    const { fm, body } = parseNote(fs.readFileSync(notePath(home, slug), 'utf8'));
    fs.mkdirSync(path.dirname(arch), { recursive: true });
    const kept = fm.filter(([k]) => k !== 'archived');
    fs.writeFileSync(arch, formatNote([...kept, ['archived', today()]], body));
    fs.unlinkSync(notePath(home, slug));
    touched.add(noteRel(slug));
    touched.add(archivedNoteRel(slug));
    archived++;
  }
  if (archived) changed.push(`archived ${archived} orphan note(s) to archive/notes/`);
}

export function stripDanglingNotes(home, health, changed, touched) {
  let stripped = 0;
  for (const d of health.dangling) {
    const abs = path.join(home, d.rel);
    const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
    // Address the entry by id when it has one, not by its text.
    const hit = d.id ? findById(home, d.id) : null;
    const i = hit && hit.rel === d.rel ? hit.line : lines.indexOf(d.line);
    if (i < 0 || noteRef(lines[i]) !== d.slug) continue;
    lines[i] = setNoteMeta(lines[i], null);
    fs.writeFileSync(abs, lines.join('\n'));
    touched.add(d.rel);
    stripped++;
  }
  if (stripped) changed.push(`removed ${stripped} pointer(s) to missing notes`);
  return stripped;
}
