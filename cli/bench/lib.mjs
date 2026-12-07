// Benchmark library: scores the production functions (not copies) against
// labeled cases and reports lift over simple baselines. Pure of side
// effects on any real memory repo: recall runs against a temp directory,
// ranking is called with an injected clock, nothing is written or committed.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { corpusFromTexts, covered, flagged, isDurable } from '../lib/coverage.mjs';
import { entryTokens, episodicHits } from '../lib/core.mjs';
import { entryId } from '../lib/ids.mjs';
import { failureExcerpt, failureFromPayload, findRecall } from '../lib/recall.mjs';
import { MIN_PER_SECTION, clipEntry, pickWithinBudget, scoreEntry } from '../lib/rank.mjs';

export const DEFAULT_BUDGET = 900; // small on purpose: selection only matters when entries do not all fit
export const MAX_COUNT = 25; // the per-section cap cmdContext passes

const round = (x) => (x === null ? null : Math.round(x * 1000) / 1000);
const ratio = (n, d) => (d ? round(n / d) : null);

export function readJsonl(file) {
  if (!fs.existsSync(file)) return null;
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((l, rawIndex) => ({ l, rawIndex }))
    .filter(({ l }) => l.trim() && !l.trim().startsWith('//'))
    .map(({ l, rawIndex }) => {
      try {
        return JSON.parse(l);
      } catch (e) {
        // Report the line number in the file, not in the filtered list.
        throw new Error(`${path.basename(file)}:${rawIndex + 1}: ${e.message}`);
      }
    });
}

export function loadFixtures(dir) {
  const metaFile = path.join(dir, 'meta.json');
  const meta = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : {};
  return {
    dir,
    now: meta.now ? Date.parse(`${meta.now}T00:00:00Z`) : null,
    nowDate: meta.now || null,
    messages: readJsonl(path.join(dir, 'messages.jsonl')),
    corpus: readJsonl(path.join(dir, 'corpus.jsonl')),
    contextCases: readJsonl(path.join(dir, 'context-cases.jsonl')),
    recallCases: readJsonl(path.join(dir, 'recall-cases.jsonl')),
  };
}

// ---- corpus rendering ----------------------------------------------------

const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

// Render a corpus row as a real entry line. Dates derive from the fixed
// `now`, so ages (and therefore recency decay) never drift with the clock.
export function renderCorpus(corpus, now) {
  return corpus.map((e) => {
    if (!/^[0-9a-f]{4,8}$/.test(String(e.id))) throw new Error(`corpus entry id "${e.id}" must be 4-8 hex chars`);
    // The scope names a file under the temp home in the recall run, so it
    // must stay a plain name: no path separators or dot segments.
    if (e.scope !== undefined && !/^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(String(e.scope)))
      throw new Error(`corpus entry ${e.id}: scope "${e.scope}" must be a plain name (letters, digits, - and _)`);
    const meta = [`added: ${isoDay(now - e.ageDays * 864e5)}`, `kind: ${e.kind}`];
    if (e.scope) meta.push(`project: ${e.scope}`);
    meta.push(`id: ${e.id}`);
    // One physical line, as `amr add` writes it: a newline in the text would
    // strand the trailing metadata (and the id) on a line recall never reads.
    const text = String(e.text).replace(/\s+/g, ' ').trim();
    return { ...e, line: `- ${text} [${meta.join('; ')}]` };
  });
}

// Production's id reader: trailing metadata only, so an "id: deadbeef" inside
// an entry's text cannot be mistaken for the entry's id.
const idOf = entryId;

// ---- flagger -------------------------------------------------------------

function prf(tp, fp, fn) {
  const precision = ratio(tp, tp + fp);
  const recall = ratio(tp, tp + fn);
  const f1 = precision && recall ? round((2 * precision * recall) / (precision + recall)) : precision === null || recall === null ? null : 0;
  return { tp, fp, fn, precision, recall, f1 };
}

function scoreFlagger(messages, predict) {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  const wrong = [];
  for (const m of messages) {
    const p = predict(m.text);
    if (p && m.durable) tp++;
    else if (p && !m.durable) (fp++, wrong.push({ id: m.id, error: 'false-positive' }));
    else if (!p && m.durable) (fn++, wrong.push({ id: m.id, error: 'false-negative' }));
  }
  return { ...prf(tp, fp, fn), wrong };
}

export function runFlagger(messages) {
  const unlabeled = messages.filter((m) => typeof m.durable !== 'boolean');
  if (unlabeled.length)
    throw new Error(
      `messages.jsonl: ${unlabeled.length} row(s) lack a boolean "durable" label (first: ${unlabeled
        .slice(0, 5)
        .map((m) => m.id)
        .join(', ')})`
    );
  return {
    n: messages.length,
    durable: messages.filter((m) => m.durable).length,
    production: scoreFlagger(messages, isDurable),
    baselines: {
      'flag-everything': scoreFlagger(messages, () => true),
      'markers-without-dump-filter': scoreFlagger(messages, flagged),
    },
  };
}

// ---- coverage matcher ----------------------------------------------------

// Naive baseline: covered only when any four consecutive words of the
// message appear verbatim in the corpus. What `covered` adds over this is
// paraphrase tolerance (and, as the errors show, some over-eagerness).
function verbatimOnly(text, corpusText) {
  const norm = (s) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const words = norm(text);
  const c = ` ${norm(corpusText).join(' ')} `;
  for (let i = 0; i + 4 <= words.length; i++) if (c.includes(` ${words.slice(i, i + 4).join(' ')} `)) return true;
  return false;
}

function scoreMatcher(rows, predict) {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  const wrong = [];
  for (const m of rows) {
    const p = predict(m.text);
    if (p && m.covered) tp++;
    else if (p && !m.covered) (fp++, wrong.push({ id: m.id, error: 'said-covered-but-not' }));
    else if (!p && m.covered) (fn++, wrong.push({ id: m.id, error: 'said-missing-but-covered' }));
    else tn++;
  }
  return { tp, fp, fn, tn, accuracy: ratio(tp + tn, rows.length), ...prf(tp, fp, fn), wrong };
}

// Positive class = "already covered by memory". Scored on messages a human
// labeled durable, independent of whether the flagger would have caught them.
export function runMatcher(messages, corpusTexts) {
  const rows = messages.filter((m) => m.durable && typeof m.covered === 'boolean');
  const corpus = corpusFromTexts(corpusTexts);
  const flat = corpusTexts.join(' ');
  return {
    n: rows.length,
    covered: rows.filter((m) => m.covered).length,
    production: scoreMatcher(rows, (t) => covered(t, corpus)),
    baselines: {
      'never-covered': scoreMatcher(rows, () => false),
      'verbatim-4-words-only': scoreMatcher(rows, (t) => verbatimOnly(t, flat)),
    },
  };
}

// ---- context ranking -----------------------------------------------------

// Greedy fill in a given order with the same floor/cap rules the
// production picker uses, for baselines that rank differently.
function greedyPick(ordered, maxCount, budget) {
  const chosen = [];
  let chars = 0;
  for (const e of ordered) {
    if (chosen.length >= maxCount) break;
    if (chars + e.line.length > budget) {
      if (chosen.length >= MIN_PER_SECTION) continue;
      const clipped = clipEntry(e.line);
      chosen.push(clipped);
      chars += clipped.length;
      continue;
    }
    chosen.push(e.line);
    chars += e.line.length;
  }
  return chosen;
}

function summarizeContext(cases, pick, rankOf) {
  let allHit = 0;
  let expectedHit = 0;
  let expectedTotal = 0;
  let rr = 0;
  const failed = [];
  for (const c of cases) {
    const got = new Set(pick(c).map(idOf));
    const hits = c.expect.filter((id) => got.has(id)).length;
    expectedHit += hits;
    expectedTotal += c.expect.length;
    if (hits === c.expect.length) allHit++;
    else failed.push(c.id);
    const ranking = rankOf(c);
    const pos = ranking.findIndex((id) => c.expect.includes(id));
    rr += pos < 0 ? 0 : 1 / (pos + 1);
  }
  return {
    cases: cases.length,
    hitRate: ratio(allHit, cases.length),
    entryRecall: ratio(expectedHit, expectedTotal),
    mrr: round(rr / cases.length),
    failed,
  };
}

// Score the shipped ranker (pickWithinBudget + scoreEntry) for each case's
// work signal, under a char budget. The pool is global entries plus the
// current project's ("demo-app"), as in a pooled digest; other projects'
// entries are excluded the way scope filtering excludes them.
export function runContext(cases, rendered, now, { budget = DEFAULT_BUDGET, project = 'demo-app' } = {}) {
  const pool = rendered.filter((e) => !e.scope || e.scope === project);
  const lines = pool.map((e) => e.line);
  const isNoise = (l) => episodicHits(l).length > 0;
  const signalOf = (c) => entryTokens(c.signal);
  const byScore = (signal) =>
    pool
      .map((e, i) => ({ e, i, s: scoreEntry(e.line, {}, isNoise, now, signal) }))
      .sort((a, b) => b.s - a.s || b.i - a.i)
      .map((r) => r.e);
  const newest = [...pool].sort((a, b) => a.ageDays - b.ageDays || pool.indexOf(b) - pool.indexOf(a));
  const per = (c) => c.budget ?? budget;

  return {
    budget,
    poolSize: pool.length,
    production: summarizeContext(
      cases,
      (c) => pickWithinBudget(lines, MAX_COUNT, per(c), {}, isNoise, signalOf(c), now).items,
      (c) => byScore(signalOf(c)).map((e) => e.id)
    ),
    baselines: {
      'newest-first': summarizeContext(
        cases,
        (c) => greedyPick(newest, MAX_COUNT, per(c)),
        () => newest.map((e) => e.id)
      ),
      'kind+recency-no-signal': summarizeContext(
        cases,
        (c) => greedyPick(byScore(null), MAX_COUNT, per(c)),
        () => byScore(null).map((e) => e.id)
      ),
    },
  };
}

// ---- failure recall ------------------------------------------------------

function payloadFor(c) {
  return { tool_name: c.tool || 'Bash', tool_response: { exit_code: c.exit ?? 1, stdout: c.output } };
}

// Same three steps cmdRecall takes from a hook payload to the text it scores.
function excerptFor(c) {
  const failure = failureFromPayload(payloadFor(c));
  return failure === null ? '' : failureExcerpt(failure, { fallbackTail: true });
}

// Baseline with no failure gate and no rarity gate: any shared 5+ letter
// word against any entry fires. This is what recall would do if silence
// were not a design goal.
function naiveRecall(c, rendered, limit = 2) {
  const out = new Set(String(c.output).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 5));
  return rendered
    .filter((e) => !e.scope)
    .map((e) => ({ id: e.id, n: [...entryTokens(e.line)].filter((w) => w.length >= 5 && out.has(w)).length }))
    .filter((x) => x.n > 0)
    .sort((a, b) => b.n - a.n)
    .slice(0, limit)
    .map((x) => x.id);
}

function summarizeRecall(cases, fire) {
  const should = cases.filter((c) => c.expect.length);
  const silent = cases.filter((c) => !c.expect.length);
  let hit = 0;
  let shown = 0;
  let relevantShown = 0;
  let falseFires = 0;
  const missed = [];
  const noisy = [];
  for (const c of cases) {
    const ids = fire(c);
    shown += ids.length;
    relevantShown += ids.filter((id) => c.expect.includes(id)).length;
    if (c.expect.length) {
      if (c.expect.some((id) => ids.includes(id))) hit++;
      else missed.push(c.id);
    } else if (ids.length) {
      falseFires++;
      noisy.push(c.id);
    }
  }
  return {
    shouldFire: should.length,
    hitAt2: ratio(hit, should.length),
    shouldStaySilent: silent.length,
    falseFireRate: ratio(falseFires, silent.length),
    precision: ratio(relevantShown, shown),
    missed,
    noisy,
  };
}

export function runRecall(cases, rendered) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'amrbench-'));
  try {
    const globals = rendered.filter((e) => !e.scope);
    fs.writeFileSync(path.join(home, 'pitfalls.md'), `# bench\n\n${globals.map((e) => e.line).join('\n')}\n`);
    fs.mkdirSync(path.join(home, 'projects'), { recursive: true });
    for (const slug of new Set(rendered.filter((e) => e.scope).map((e) => e.scope)))
      fs.writeFileSync(
        path.join(home, 'projects', `${slug}.md`),
        `# Project: ${slug}\n\n${rendered.filter((e) => e.scope === slug).map((e) => e.line).join('\n')}\n`
      );
    return {
      production: summarizeRecall(cases, (c) => {
        const text = excerptFor(c);
        return text ? findRecall(home, text, { cwd: null, knownFailure: true }).map((h) => h.id) : [];
      }),
      baselines: { 'keyword-overlap-no-gates': summarizeRecall(cases, (c) => naiveRecall(c, rendered)) },
    };
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

// ---- driver --------------------------------------------------------------

export function runAll(dir, { budget } = {}) {
  const fx = loadFixtures(dir);
  const result = { fixtures: dir, now: fx.nowDate };
  if (fx.messages) {
    result.flagger = runFlagger(fx.messages);
    if (fx.corpus) {
      const now = fx.now ?? Date.now();
      result.matcher = runMatcher(fx.messages, renderCorpus(fx.corpus, now).map((e) => e.line));
    }
  }
  if (fx.corpus) {
    if (fx.now === null) result.warning = 'no meta.json "now": ages are relative to today, so context numbers drift day to day';
    const now = fx.now ?? Date.now();
    const rendered = renderCorpus(fx.corpus, now);
    if (fx.contextCases) result.context = runContext(fx.contextCases, rendered, now, { budget });
    if (fx.recallCases) result.recall = runRecall(fx.recallCases, rendered);
  }
  return result;
}
