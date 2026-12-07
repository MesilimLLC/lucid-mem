#!/usr/bin/env node
// Terminal labeling helper for the private gold set written by extract.mjs.
// It shows one candidate message at a time and records your verdict. It never
// runs amr's flagger or matcher, so nothing here can anchor your labels.
//
//   node bench/label.mjs <private dir> [--force]
//
// Keys: y = yes, n = no, s = skip for now, b = back (undo the last answer),
//       q = quit. Progress is saved after every answer to labels.progress.json,
//       so you can quit and resume. On exit, messages.jsonl is written with
//       the rows labeled so far (a partial set scores fine but is a smaller
//       sample, so label everything before trusting the numbers).
//
// For rows you mark durable, the tool lists the three memory entries that
// share the most words with the message, as a reading aid for the "covered"
// question. That is plain word overlap, not amr's matcher.

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const PROGRESS = 'labels.progress.json';
const CANDIDATES = 'messages.candidates.jsonl';
const OUTPUT = 'messages.jsonl';

const words = (s) => new Set(String(s).toLowerCase().match(/[a-z0-9_]{4,}/g) || []);

export function suggest(text, corpus, n = 3) {
  const mine = words(text);
  return corpus
    .map((c) => {
      let hit = 0;
      for (const w of words(c.text)) if (mine.has(w)) hit++;
      return { c, hit };
    })
    .filter((x) => x.hit > 0)
    .sort((a, b) => b.hit - a.hit)
    .slice(0, n)
    .map((x) => x.c);
}

function readJsonl(file) {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l, i) => {
      try {
        return JSON.parse(l);
      } catch (e) {
        throw new Error(`${path.basename(file)}:${i + 1}: ${e.message}`);
      }
    });
}

function saveAtomic(file, text) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

export function exportLabeled(dir, rows, labels) {
  const done = rows.filter((r) => labels[r.id]);
  const lines = done.map((r) => {
    const { covered: _drop, ...rest } = r;
    const l = labels[r.id];
    return JSON.stringify(l.durable ? { ...rest, durable: true, covered: l.covered } : { ...rest, durable: false });
  });
  saveAtomic(path.join(dir, OUTPUT), lines.length ? lines.join('\n') + '\n' : '');
  return done.length;
}

function load(dir, force) {
  const cand = path.join(dir, CANDIDATES);
  if (!fs.existsSync(cand)) throw new Error(`${CANDIDATES} not found in ${dir}; run bench/extract.mjs first`);
  const rows = readJsonl(cand);
  const prog = path.join(dir, PROGRESS);
  if (!fs.existsSync(prog) && fs.existsSync(path.join(dir, OUTPUT)) && !force) {
    throw new Error(`${OUTPUT} already exists and was not written by this tool; refusing to overwrite it (use --force)`);
  }
  const labels = fs.existsSync(prog) ? JSON.parse(fs.readFileSync(prog, 'utf8')) : {};
  const corpusFile = path.join(dir, 'corpus.jsonl');
  const corpus = fs.existsSync(corpusFile) ? readJsonl(corpusFile) : [];
  return { rows, labels, corpus, prog };
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}...` : s);

export async function main(argv, { input = process.stdin, out = (s) => process.stdout.write(s) } = {}) {
  const force = argv.includes('--force');
  const dirArg = argv.find((a) => !a.startsWith('--'));
  if (!dirArg) throw new Error('usage: node bench/label.mjs <private dir> [--force]');
  const dir = path.resolve(dirArg);
  const { rows, labels, corpus, prog } = load(dir, force);

  const rl = readline.createInterface({ input });
  const it = rl[Symbol.asyncIterator]();
  const ask = async (prompt, keys) => {
    for (;;) {
      out(prompt);
      const { value, done } = await it.next();
      if (done) return 'q';
      const k = String(value).trim().toLowerCase();
      if (keys.includes(k)) return k;
      out(`  one of: ${keys.join(' ')}\n`);
    }
  };

  const queue = rows.filter((r) => !labels[r.id]);
  const history = [];
  const save = () => saveAtomic(prog, JSON.stringify(labels));
  const total = rows.length;
  let skips = 0; // consecutive skips
  let quit = false;

  while (queue.length && !quit) {
    const row = queue[0];
    const n = Object.keys(labels).length;
    out(`\n[${n + 1}/${total}] ${row.id} ${row.date || ''}\n${clip(row.text, 1200)}\n\n`);
    const a = await ask('durable? (y/n/s/b/q) ', ['y', 'n', 's', 'b', 'q']);
    if (a !== 's') skips = 0;
    if (a === 'q') quit = true;
    else if (a === 's') {
      queue.push(queue.shift());
      if (++skips >= queue.length) quit = true; // everything left was skipped once
    } else if (a === 'b') {
      const prev = history.pop();
      if (!prev) out('  nothing to undo\n');
      else {
        delete labels[prev.id];
        queue.unshift(prev);
        save();
      }
    } else if (a === 'n') {
      labels[row.id] = { durable: false };
      history.push(queue.shift());
      save();
    } else {
      const near = suggest(row.text, corpus);
      if (near.length) out(`  closest memory entries (word overlap only):\n${near.map((c) => `   - ${clip(c.text, 160)}`).join('\n')}\n`);
      const c = await ask('already covered by memory? (y/n/b/q) ', ['y', 'n', 'b', 'q']);
      if (c === 'q') quit = true;
      else if (c !== 'b') {
        labels[row.id] = { durable: true, covered: c === 'y' };
        history.push(queue.shift());
        save();
      }
    }
  }
  rl.close();

  const labeled = exportLabeled(dir, rows, labels);
  const left = total - labeled;
  const durable = Object.values(labels).filter((l) => l.durable).length;
  return { dir, labeled, total, left, durable, output: path.join(dir, OUTPUT) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
    .then((r) => {
      console.log(`\nlabeled ${r.labeled}/${r.total} (${r.durable} durable), ${r.left} left. wrote ${r.output}`);
      if (r.left) console.log('run again to resume; label every row before trusting the numbers.');
      else console.log(`next: node bench/run.mjs --gold ${r.dir}`);
    })
    .catch((e) => {
      console.error(`error: ${e.message}`);
      process.exit(1);
    });
}
