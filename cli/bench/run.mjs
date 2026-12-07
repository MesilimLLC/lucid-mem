#!/usr/bin/env node
// Usage: node bench/run.mjs [--gold <dir>] [--budget N] [--json]
// Default fixtures are the synthetic seed set in bench/fixtures/synthetic.
// Point --gold at a private directory (outside this repo) that follows the
// formats in bench/README.md to score real, human-labeled data.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAll } from './lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i < 0 ? undefined : args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true;
};

const goldArg = flag('gold');
if (goldArg === true) {
  console.error('error: --gold requires a directory path');
  process.exit(1);
}
const dir = path.resolve(goldArg || path.join(here, 'fixtures', 'synthetic'));
if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
  console.error(`error: fixture directory not found: ${dir}`);
  process.exit(1);
}
const budgetArg = flag('budget');
let budget;
if (budgetArg !== undefined) {
  budget = budgetArg === true ? NaN : Number(budgetArg);
  if (!Number.isFinite(budget) || budget <= 0) {
    console.error('error: --budget requires a positive number of characters');
    process.exit(1);
  }
}
const r = runAll(dir, { budget });

if (flag('json')) {
  process.stdout.write(JSON.stringify(r, null, 2) + '\n');
  process.exit(0);
}

const pct = (x) => (x === null || x === undefined ? '  n/a' : (x * 100).toFixed(1).padStart(5) + '%');
const row = (name, cells) => console.log(`  ${name.padEnd(42)}${cells.join('  ')}`);
const head = (title, cols) => {
  console.log(`\n${title}`);
  row('', cols.map((c) => c.padStart(8)));
};
const cells = (xs) => xs.map((x) => pct(x).padStart(8));

console.log(`fixtures: ${r.fixtures}${r.now ? ` (clock fixed at ${r.now})` : ''}`);
if (r.warning) console.log(`warning: ${r.warning}`);

if (r.flagger) {
  head(`Flagger: does isDurable() agree with the human label? (${r.flagger.n} messages, ${r.flagger.durable} durable)`, ['prec', 'recall', 'F1']);
  const f = (name, s) => row(name, cells([s.precision, s.recall, s.f1]));
  f('isDurable (production)', r.flagger.production);
  for (const [k, v] of Object.entries(r.flagger.baselines)) f(`  baseline: ${k}`, v);
  if (r.flagger.production.wrong.length) console.log('  errors: ' + r.flagger.production.wrong.map((w) => `${w.id}:${w.error}`).join(' '));
}

if (r.matcher) {
  head(`Matcher: does covered() agree on already-saved? (${r.matcher.n} durable messages, ${r.matcher.covered} covered)`, ['acc', 'prec', 'recall']);
  const f = (name, s) => row(name, cells([s.accuracy, s.precision, s.recall]));
  f('covered (production)', r.matcher.production);
  for (const [k, v] of Object.entries(r.matcher.baselines)) f(`  baseline: ${k}`, v);
  if (r.matcher.production.wrong.length) console.log('  errors: ' + r.matcher.production.wrong.map((w) => `${w.id}:${w.error}`).join(' '));
}

if (r.context) {
  head(`Context: is the expected entry in the digest? (${r.context.production.cases} cases, budget ${r.context.budget} chars, pool ${r.context.poolSize})`, ['hit', 'recall', 'MRR']);
  const f = (name, s) => row(name, [pct(s.hitRate).padStart(8), pct(s.entryRecall).padStart(8), String(s.mrr).padStart(8)]);
  f('pickWithinBudget (production)', r.context.production);
  for (const [k, v] of Object.entries(r.context.baselines)) f(`  baseline: ${k}`, v);
  if (r.context.production.failed.length) console.log('  missed: ' + r.context.production.failed.join(' '));
}

if (r.recall) {
  head(`Recall: fires on the right failures, silent otherwise (${r.recall.production.shouldFire} should fire, ${r.recall.production.shouldStaySilent} should stay silent)`, ['hit@2', 'false-fire', 'prec']);
  const f = (name, s) => row(name, cells([s.hitAt2, s.falseFireRate, s.precision]));
  f('findRecall (production)', r.recall.production);
  for (const [k, v] of Object.entries(r.recall.baselines)) f(`  baseline: ${k}`, v);
  const p = r.recall.production;
  if (p.missed.length) console.log('  missed: ' + p.missed.join(' '));
  if (p.noisy.length) console.log('  false fires: ' + p.noisy.join(' '));
}
console.log('');
