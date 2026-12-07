#!/usr/bin/env node
// Build the raw material for a private, human-labeled gold set from your own
// transcripts and memory repo. Nothing is labeled for you (labels from a
// model would be circular) and nothing is written inside this repository.
//
//   node bench/extract.mjs --out <private dir> [--days 30] [--max 300]
//                          [--seed 1] [--memory <dir>] [--no-corpus] [--force]
//
// Writes, into <private dir>:
//   messages.candidates.jsonl  user messages, redacted, durable/covered null
//   corpus.jsonl               live memory entries, redacted, real ages
//   meta.json                  { now } so ages do not drift
//   LABELING.md                what to do next
//
// Redaction is best-effort pattern matching, not a guarantee: read what you
// are about to publish. The output directory must stay private.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { entryKind, looksSecret, resolveHome, trailingMeta } from '../lib/core.mjs';
import { allLiveEntries, entryScope } from '../lib/consolidate.mjs';
import { entryId } from '../lib/ids.mjs';
import { collectSessions, extractMessages } from '../lib/harvest.mjs';
import { isDump, isDurable } from '../lib/coverage.mjs';
import { redactCredentials } from '../lib/reflect.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const MAX_TEXT = 500;

// ---- redaction -----------------------------------------------------------

// Mask what commonly identifies a person or a machine. Returns null when the
// text still looks like a credential afterwards (the caller drops it).
export function redact(text) {
  let t = redactCredentials(String(text))
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '<email>')
    .replace(/https?:\/\/[^\s)>"']+/gi, (u) => u.replace(/[?#].*$/, ''))
    .replace(/\b[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"']+/gi, (m) => m.replace(/(Users[\\/]+)[^\\/\s"']+$/i, '$1<user>'))
    .replace(/\/(?:Users|home)\/[^/\s"']+/g, (m) => m.replace(/\/[^/]+$/, '/<user>'))
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '<ip>')
    .replace(/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, '<token>')
    .replace(/\s+/g, ' ')
    .trim();
  if (looksSecret(t)) return null;
  if (t.length > MAX_TEXT) t = `${t.slice(0, MAX_TEXT).trimEnd()}…`;
  return t;
}

// ---- sampling ------------------------------------------------------------

// Small seeded PRNG so a run is reproducible (mulberry32).
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled(arr, rand) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Three strata so the labeled set can measure the flagger in both
// directions: messages it would flag, messages it would drop as dumps, and
// the rest of the chatter. A set made only of flagged messages cannot
// reveal what the flagger misses. Quotas are equal thirds; unused quota
// moves to the other strata.
export function sample(messages, max, rand) {
  const strata = { flagged: [], dump: [], chatter: [] };
  for (const m of messages) {
    if (isDurable(m.text)) strata.flagged.push(m);
    else if (isDump(m.text)) strata.dump.push(m);
    else strata.chatter.push(m);
  }
  for (const k of Object.keys(strata)) strata[k] = shuffled(strata[k], rand);
  // Split the budget across the non-empty strata up front, smallest stratum
  // first, so a small stratum keeps its share instead of being starved by
  // larger ones; whatever a stratum cannot use goes to the others.
  const names = Object.keys(strata)
    .filter((k) => strata[k].length)
    .sort((x, y) => strata[x].length - strata[y].length);
  const picked = [];
  let left = max;
  names.forEach((k, i) => {
    const take = strata[k].splice(0, Math.min(strata[k].length, Math.ceil(left / (names.length - i))));
    picked.push(...take);
    left -= take.length;
  });
  return shuffled(picked, rand);
}

// ---- corpus --------------------------------------------------------------

const LATEST = /(?:added|updated):\s*(\d{4}-\d{2}-\d{2})/g;

// Same dates the ranker reads, including the legacy bare leading date.
function ageDays(line, now) {
  const meta = trailingMeta(line);
  const ds = [...meta.matchAll(LATEST)].map((m) => m[1]);
  const bare = meta.match(/^\s*(\d{4}-\d{2}-\d{2})/);
  if (bare) ds.push(bare[1]);
  ds.sort();
  const d = ds[ds.length - 1];
  return d ? Math.max(0, Math.round((now - Date.parse(`${d}T00:00:00Z`)) / 864e5)) : 60;
}

const KINDS = new Set(['pitfall', 'decision', 'preference', 'howto', 'fact', 'state']);

export function corpusRows(home, now) {
  const rows = [];
  let dropped = 0;
  for (const { line, rel } of allLiveEntries(home)) {
    const body = line.replace(/^\s*-\s*/, '').replace(/\s*\[[^\]]*\]\s*$/, '');
    const text = redact(body);
    if (!text) {
      dropped++;
      continue;
    }
    const id = entryId(line) || crypto.createHash('sha1').update(line).digest('hex').slice(0, 8);
    const kind = KINDS.has(entryKind(line)) ? entryKind(line) : 'fact';
    const scope = [...entryScope(line, rel)][0];
    rows.push({
      id,
      kind,
      ageDays: ageDays(line, now),
      ...(scope ? { scope: scope.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+/, '') || undefined } : {}),
      text,
    });
  }
  return { rows, dropped };
}

// ---- guards --------------------------------------------------------------

const repoRoot = () => {
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: here, encoding: 'utf8' });
  return r.status === 0 ? path.resolve(r.stdout.trim()) : null;
};

export const isInside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

// Resolve symlinks in the longest existing prefix of `p`, then re-append the
// part that does not exist yet, so a not-yet-created output directory under a
// symlinked ancestor is judged by where it would really land.
export function realTarget(p) {
  let cur = path.resolve(p);
  const rest = [];
  while (!fs.existsSync(cur)) {
    const up = path.dirname(cur);
    if (up === cur) break;
    rest.unshift(path.basename(cur));
    cur = up;
  }
  let real = cur;
  try {
    real = fs.realpathSync.native(cur);
  } catch {}
  return path.join(real, ...rest);
}

// ---- main ----------------------------------------------------------------

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument: ${a}`);
    const k = a.slice(2);
    if (['no-corpus', 'force'].includes(k)) o[k] = true;
    else {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`--${k} requires a value`);
      o[k] = v;
    }
  }
  return o;
}

const positive = (v, name, dflt) => {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`--${name} requires a positive integer`);
  return n;
};

const OUTPUT_NAMES = ['messages.candidates.jsonl', 'corpus.jsonl', 'messages.jsonl', 'meta.json', 'LABELING.md'];

function assertOutsideRepo(out) {
  const root = repoRoot();
  if (!root) return;
  if (isInside(out, root) || isInside(realTarget(out), realTarget(root)))
    throw new Error(`refusing to write inside the repository (${root}): gold data must stay private`);
}

function resolveMemory(o) {
  if (o['no-corpus']) return null;
  const home = path.resolve(o.memory || resolveHome());
  if (o.memory && !(fs.existsSync(home) && fs.statSync(home).isDirectory()))
    throw new Error(`--memory directory not found: ${home} (use --no-corpus to skip the corpus)`);
  return home;
}

function preflightOutputs(out, force) {
  const targets = OUTPUT_NAMES.map((n) => path.join(out, n));
  // A symlinked output file would redirect the write somewhere unchecked.
  for (const f of targets) {
    let st = null;
    try {
      st = fs.lstatSync(f);
    } catch {}
    if (st?.isSymbolicLink()) throw new Error(`refusing to write through a symlink: ${f}`);
  }
  const existing = targets.filter((f) => fs.existsSync(f));
  if (existing.length && !force)
    throw new Error(`refusing to overwrite existing files (labels may live there): ${existing.join(', ')}; pass --force to replace`);
}

// Redacted, de-duplicated user messages from recent transcripts.
function gatherMessages(days, max) {
  const since = Date.now() - days * 864e5;
  const found = collectSessions(since);
  const raw = extractMessages(found, { max: max * 8, since });
  const seen = new Set();
  const messages = [];
  let dropped = 0;
  for (const m of raw) {
    const text = redact(m.text);
    if (!text || text.length < 15) dropped++;
    else if (!seen.has(text)) {
      seen.add(text);
      messages.push({ host: m.host, date: m.mtime.slice(0, 10), text });
    }
  }
  return { found: found.length, dropped, messages };
}

function writeCorpus(out, home, now) {
  if (!home || !fs.existsSync(home)) return { count: 0, dropped: 0 };
  const { rows, dropped } = corpusRows(home, now);
  fs.writeFileSync(path.join(out, 'corpus.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
  return { count: rows.length, dropped };
}

function writeLabeling(out, { picked, found, days, seed, corpusCount }) {
  fs.writeFileSync(
    path.join(out, 'LABELING.md'),
    [
      '# Labeling',
      '',
      `Extracted ${picked.length} candidate messages from ${found} transcript file(s) over ${days} days (seed ${seed}), and ${corpusCount} memory entries.`,
      '',
      '1. Read `messages.candidates.jsonl` and set, for every row:',
      '   - `durable`: `true` if the message states something worth persisting across sessions (preference, decision, correction, rule, root cause); otherwise `false`.',
      '   - `covered`: only for `durable: true` rows. `true` if `corpus.jsonl` already holds it (paraphrase counts), otherwise `false`. Leave `null` on `durable: false` rows or delete the key.',
      '2. Label without looking at what `amr` would do with a message; the point is to measure it against you.',
      '3. Save the labeled file as `messages.jsonl` (the runner ignores `*.candidates.jsonl`), or label in the terminal with `node bench/label.mjs <this directory>`.',
      '4. Optional: author `context-cases.jsonl` and `recall-cases.jsonl` by hand from real sessions (formats in `bench/README.md` in the repo). Take each work signal from the session, not from the entry it should find.',
      '5. Run `node bench/run.mjs --gold <this directory>`.',
      '',
      'Redaction is best-effort. Read everything before sharing any of it, and keep this directory out of git. Publish aggregate metrics and the label counts, not the text.',
      '',
    ].join('\n')
  );
}

export function main(argv) {
  const o = parseArgs(argv);
  if (!o.out) throw new Error('--out <private directory> is required');
  const out = path.resolve(o.out);
  assertOutsideRepo(out);
  const days = positive(o.days, 'days', 30);
  const max = positive(o.max, 'max', 300);
  const seed = positive(o.seed, 'seed', 1);
  const home = resolveMemory(o);
  preflightOutputs(out, o.force);

  const { found, dropped, messages } = gatherMessages(days, max);
  const picked = sample(messages, max, rng(seed));

  fs.mkdirSync(out, { recursive: true });
  // The corpus ages are measured against the same midnight meta.json stores,
  // so the runner reconstructs each entry's added date exactly.
  const now = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
  fs.writeFileSync(
    path.join(out, 'messages.candidates.jsonl'),
    picked
      .map((m, i) => JSON.stringify({ id: `g${String(i + 1).padStart(3, '0')}`, host: m.host, date: m.date, text: m.text, durable: null, covered: null }))
      .join('\n') + (picked.length ? '\n' : '')
  );
  fs.writeFileSync(path.join(out, 'meta.json'), JSON.stringify({ now: new Date(now).toISOString().slice(0, 10) }, null, 2) + '\n');

  const corpus = writeCorpus(out, home, now);
  writeLabeling(out, { picked, found, days, seed, corpusCount: corpus.count });

  return { out, found, candidates: picked.length, droppedMessages: dropped, corpus: corpus.count, droppedCorpus: corpus.dropped };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const r = main(process.argv.slice(2));
    console.log(
      `wrote ${r.candidates} candidate messages (from ${r.found} transcript files, ${r.droppedMessages} dropped as too short or secret-shaped) and ${r.corpus} corpus entries (${r.droppedCorpus} dropped) to ${r.out}`
    );
    console.log(`next: label messages.candidates.jsonl, see ${path.join(r.out, 'LABELING.md')}`);
  } catch (e) {
    console.error(`error: ${e.message}`);
    process.exit(1);
  }
}
