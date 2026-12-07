# amr bench

Scores the shipped scorers, not copies of them, against labeled cases and
reports lift over simple baselines:

```sh
npm run bench                          # synthetic seed set
npm run bench -- --json                # machine-readable
node bench/run.mjs --gold /path/to/private/gold --budget 6000
```

| Part | Production function | Question | Metrics | Baselines |
|---|---|---|---|---|
| Flagger | `isDurable` (`lib/coverage.mjs`) | Does the save-rate heuristic agree with a human on "durable"? | precision, recall, F1 | flag everything; markers without the dump filter |
| Matcher | `covered` (`lib/coverage.mjs`) | Does it agree on "already in memory"? | accuracy, precision, recall | never covered; verbatim 4-word match |
| Context | `pickWithinBudget` + `scoreEntry` (`lib/rank.mjs`) | Is the entry the session needed in the digest, under the char budget? | case hit rate, entry recall, MRR | newest-first; kind + recency without the work signal |
| Recall | `failureFromPayload` + `failureExcerpt` + `findRecall` (`lib/recall.mjs`) | Does it surface the right entry on a real failure and stay silent otherwise? | hit@2, false-fire rate, precision | keyword overlap with no failure or rarity gates |

Nothing here touches a real memory repo. Recall runs against a temp
directory, ranking takes an injected clock, and nothing is written or
committed.

## What the synthetic set is, and is not

`fixtures/synthetic/` is invented content. It exercises the harness, includes
deliberate cases the heuristics get wrong, and pins regressions in
`test/bench.test.mjs`. It is **not evidence of real-world accuracy**: the
work signals in the context cases were written knowing the target entry, so
those numbers are optimistic, and the sets are tiny. A claim about how amr
performs needs a gold set built from real sessions (below).

## Fixture formats

A fixture directory holds any of these files; parts without their files are
skipped. JSONL files are one JSON object per line; blank lines and lines
starting with `//` are ignored.

### `meta.json`
```json
{ "now": "2026-12-01" }
```
Fixes the clock. Corpus ages are offsets from it, so decay never drifts.
Without it, ages are relative to today and context numbers change daily
(the runner warns).

### `messages.jsonl` (flagger, matcher)
```json
{"id":"m01","text":"prefer pnpm over npm","durable":true,"covered":true}
{"id":"m02","text":"looks good, ship it","durable":false}
```
`durable`: a human says the message states something worth persisting across
sessions (preference, decision, correction, rule, root cause). `covered`:
for durable messages only, whether the corpus already holds it (paraphrase
counts). Messages are scored against the corpus in `corpus.jsonl`.

### `corpus.jsonl` (context, recall, matcher)
```json
{"id":"a101","kind":"pitfall","ageDays":12,"text":"When X, do Y, because Z."}
{"id":"a201","kind":"decision","ageDays":9,"scope":"demo-app","text":"..."}
```
`id`: 4-8 hex chars. `kind`: `pitfall|decision|preference|howto|fact|state`.
`ageDays`: days before `meta.now`. `scope`: optional project name; omitted
means global. Do not set `expires`: it is judged against the real clock.
Entries are rendered as real memory lines (`- text [added: ...; kind: ...; id: ...]`).

### `context-cases.jsonl`
```json
{"id":"c01","signal":"demo-app fix/lockfile-ci pnpm-lock.yaml frozen install","expect":["a102"],"budget":900}
```
`signal`: the work signal text, built as `workSignalTokens` does (project
name, cwd tail, branch, recent commit subjects and files, last user prompt).
For a gold set, take it from the real session, not from the target entry.
`expect`: ids that should be in the digest. `budget`: chars, default 900
(small on purpose: selection only matters when entries do not all fit).
The ranked pool is global entries plus the `demo-app` project's, in **one
section**. Production ranks each section (current project, pooled, global)
with its own floor of 3 entries, spending one shared budget in a fixed
order, and inside a project it uses no globals; none of that is modelled,
so treat this as the ranker's relevance behaviour, not the full digest.

### `recall-cases.jsonl`
```json
{"id":"r01","tool":"Bash","exit":1,"output":"ERR_PNPM_OUTDATED_LOCKFILE ...","expect":["a102"]}
{"id":"s01","tool":"Bash","exit":0,"output":"Done in 2s","expect":[],"note":"must stay silent"}
```
The case is wrapped in a hook-shaped payload and run through the same steps
`amr recall --hook` takes. `expect: []` means the hook must say nothing, so
include successes, read-only tools, unrelated failures and cross-project
matches. Recall runs with no working directory, so only global entries can
fire; project-scoped entries serve as leak checks.

## Building a real gold set

Keep it outside this repo (it is MIT and public) and label by hand: labels
produced by a judge model would be circular. Redact before labeling. Aim for
a few hundred messages with both classes well represented, and report the
label counts next to every number. Publish the formats, the scripts and
aggregate metrics; keep the raw text private.

### Extractor

`bench/extract.mjs` builds the raw material from your own transcripts and
memory repo:

```
node bench/extract.mjs --out ~/private-gold [--days 30] [--max 300] [--seed 1] [--memory <dir>] [--no-corpus] [--force]
```

It writes `messages.candidates.jsonl` (redacted, `durable`/`covered` left
`null`), `corpus.jsonl` (live entries with their real ages), `meta.json` and a
`LABELING.md`. Rules it enforces:

- It refuses an `--out` inside this repository, and refuses to overwrite
  existing files (labels may live there) unless `--force`.
- Sampling is stratified (messages the flagger would flag, dump-shaped ones,
  other chatter) so flagger misses are measurable, and seeded so a run is
  reproducible. The heuristic's verdict is not written to the rows, to avoid
  anchoring your labels.
- Redaction masks emails, URL query strings, user home paths, IPv4 addresses,
  credential-shaped strings and long tokens, and drops anything still
  secret-shaped. It is pattern matching: read the output before sharing any
  of it.

To label in the terminal, run `node bench/label.mjs ~/private-gold`: one
message at a time, `y`/`n`/`s`kip/`b`ack/`q`uit, progress saved after every
answer (`labels.progress.json`) and `messages.jsonl` rewritten on exit. For
durable rows it lists the three memory entries with the most shared words as a
reading aid for "covered"; that is plain word overlap, never amr's flagger or
matcher. It refuses to overwrite a `messages.jsonl` it did not write.

Or label the candidates by hand, save them as `messages.jsonl`, and run
`node bench/run.mjs --gold ~/private-gold`. The runner rejects rows without a
boolean `durable`, so an unlabeled file cannot be scored by accident. Project
scoped entries keep their scope name in `corpus.jsonl`, but the context pool
only counts global entries and `demo-app`, so real project entries will not be
in the context pool (the simplification noted above).

Not covered here: the harness ablation (no memory, rules only, rules plus
reflect), which needs real agent sessions and quota, and a retrieval
benchmark over real project corpora.
