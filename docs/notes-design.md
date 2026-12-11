# Design: long-form notes attached to entries

Status: phases 0–3 implemented on 2026-12-10 (recall over notes and peer resolution, phase 4, not yet). Entries with a note are durable unless `--ttl` is given (open question 4 settled that way).

## Problem

An amr entry is one Markdown bullet on one line (SPEC "Entries and metadata"). That suits a rule, such as "cap `trt_max_partition_iterations` because ORT's partitioning search hangs on int8 graphs". It has no room for the reasoning behind the rule: how the problem was diagnosed, what was ruled out, and which versions it was seen on. Without that, an agent can't tell when a rule has stopped applying.

Today there is no safe place to put that reasoning inside the memory repo:

- **Continuation lines are invisible.** Every reader keeps only lines that start with `- ` (`liveEntryLines`, `collect`, `scanIds`). A second paragraph under a bullet is ignored by ranking, expiry, `update`, `supersede` and review.
- **Every `.md` file is memory.** The walkers (`allLiveEntries`, `memFiles` in ids.mjs, `mdFiles` in dream.mjs, `cmdIndex`) recurse the whole repo except `.git` (and, for some, `archive/` and `dreams/`). Probed on a throwaway repo (2026-12-10), a hand-written `notes/x.md` with two bullets under a heading:
  - `amr ids` appended `[id: …]` to both bullets inside the note,
  - `amr index` added `[[notes/x]]` to the MEMORY.md Index,
  - and `dream --fix` would also drop exact-duplicate bullets inside the note and treat any bullet that happens to end in a dated `[...]` as an expiring entry (`dedupeAndExpire` runs over every `mdFiles` file).
- **An entry that links with `[[...]]` is only half an entry.** `amr add` gives it an id and `amr context` injects it, but `scanIds`/`findById` (`isEntry` in ids.mjs), `liveEntryLines`, `compactFile` and `dedupeAndExpire` all skip any bullet that *contains* `[[`, to avoid treating Index links as entries. Probed with SPEC's own cross-link example (`- Priya owns pricing ...; see [[team_structure]].`): `amr supersede <id>` → "no entry with id", `amr used <id>` → "no matching ids". The entry also never expires through `dream --fix`, is never compacted, and can't be found by duplicate checks or recall. The exclusion dates from the dreaming work (7a08229) and was meant for Index lines; applying it to bullets that merely contain a link looks like an oversight. Fixed in phase 0 below. It also rules out "link the entry to a note with `[[...]]`".

## Goals

1. An entry can point to a long-form note. The entry stays one line, is still injected, ranked and expires as now, and carries a short pointer to the note.
2. Notes are never parsed as entries and never listed in the MEMORY.md Index.
3. A note lives as long as at least one live entry points to it. When it no longer has one, `dream` reports it and `--fix` archives it; nothing deletes it outright.
4. `amr search` / `memory_search` find text inside notes (exact error strings, version numbers).
5. Note bodies never enter `amr context` output. The digest stays within its budget (CLAUDE.md convention).

## Non-goals (v1)

- Typed links between notes (prerequisite, contrasts). Plain `[[path]]` links in the note body are enough.
- Judge- or reflect-written notes. Notes are written explicitly by `amr add --note` or the MCP tool; queued proposals stay one line.
- Inlining a note into the digest under any budget.
- Notes in peer repos (they come along with a peer's files, but there's no special handling).

## Format

### Note file

`notes/<slug>.md`, flat directory. The slug must match `^[a-z0-9][a-z0-9-]{0,63}$`: no `/`, no `..`, no extension. That is stricter than `sanitizeFile` (core.mjs), which allows subpaths; notes don't need them.

```markdown
---
title: TensorRT EP partitioning hang on int8 ONNX models
created: 2026-12-01
updated: 2026-12-01
applies_to: onnxruntime 1.22, TensorRT 10.x, RTX 5070 / WSL2
---

## Symptom
One core at 100%, GPU idle, RSS climbing ~75 MB/s ...

## Diagnosis
...

## Fix
...
```

- Frontmatter keys: `title` (required), `created` and `updated` (set by amr), `applies_to` (optional free text, so an agent can tell whether the note matches what it's running). Other keys are allowed and ignored.
- The body is free Markdown. Bullets in it are not entries.
- A soft size cap of 16 KB: `add`/`note set` warn above it but don't refuse.
- The secret-shape check that `add` runs on entry text also runs on the note body (`--allow-secret` overrides both).

### Pointer on the entry

A new trailing-metadata key, `note`, holding the repo-relative path without `.md` (the same convention as SPEC's `[[path]]`):

```markdown
- When the TensorRT EP seems to hang on an int8 ONNX model, cap trt_max_partition_iterations, because ORT's partitioning search loops on graphs the parser keeps rejecting. [added: 2026-12-01; kind: pitfall; note: notes/tensorrt-partitioning; id: 8adf]
```

Why metadata, not an inline `[[notes/...]]`:

- It's read only from the trailing `[...]` group (`trailingMeta`), so prose that mentions "note:" can't trigger it.
- `clipEntry` keeps the trailing meta when it shortens an entry, so the pointer survives clipping in the digest.
- It sidesteps the `[[` exclusion entirely, even before phase 0 fixes it.

### Rendering in the digest

`renderEntry` moves `note:` out of the meta into the body, as it already does for `verify:`:

```
- When the TensorRT EP seems to hang ... rejecting. (note: `amr note 8adf`) [added: 2026-12-01; kind: pitfall; id: 8adf]
```

That costs about 20 characters per entry with a note, which the ranker already counts against the budget. Showing the command, not the file path, works the same for agents using the shell and agents using MCP, and doesn't depend on where `AMR_HOME` is.

## Repo walkers

Add one shared enumerator to core.mjs and replace the six private walkers with it:

```js
// Memory files: every .md under home except .git/, notes/, and
// (unless asked) archive/ and dreams/. Paths use forward slashes.
export function memoryFiles(home, { archive = false, dreams = false } = {})
```

`notes/` is always excluded. This is the one change that makes notes safe; the rest of the design builds on it. Call sites:

| Call site | Today | With `memoryFiles` |
|---|---|---|
| `allLiveEntries` (consolidate.mjs) | skips archive, dreams | `memoryFiles(home)` |
| `memFiles` (ids.mjs) | everything | `memoryFiles(home, { archive: true, dreams: true })` (ids must stay unique repo-wide) |
| `mdFiles` (dream.mjs) | everything | `memoryFiles(home, { archive: true, dreams: true })` |
| `cmdIndex` | everything but MEMORY.md | `memoryFiles(home, { archive: true, dreams: true })` minus MEMORY.md (unchanged except notes) |
| `mdFilesUnder` (commands.mjs, archive pointer count) | `archive/` | skip `archive/notes/`, or bullets in archived notes inflate the "N archived entries" count |
| triage `liveFiles`, discover | MEMORY.md + `projects/` only | unaffected |

`archive/notes/` (see lifecycle) sits under `archive/`, so it is already excluded wherever archive is.

## Commands

### Writing

```
amr add "rule text" --note <slug> [--body-file <path> | --body -]  [other add flags]
```

- Creates `notes/<slug>.md` with frontmatter, writes the body, and adds `note: notes/<slug>` to the new entry. Both files go in one commit, under the repo lock, like the existing `add`.
- If the note already exists, `add` attaches the existing note without changing it (several entries can share one note), and says so.
- `--body -` reads stdin, so an agent can pipe a heredoc. The body is never taken from the positional argument: entry text stays one line.

```
amr note set <id> (--body-file <path> | --body -)     replace the note body, bump updated:
amr note attach <id> <slug>                           point an existing entry at an existing note
amr note detach <id>                                  remove the pointer; the note stays until dream archives it
```

`note set` also renews the entry's expiry, as `amr update` does, because rewriting the reasoning is a sign the rule is still current.

### Reading

```
amr note <id|slug>      print the note (frontmatter + body), then the entries that point to it
amr note --list         slug, title, updated, pointing entry ids; orphans marked
```

### MCP (`amr serve`)

- `memory_add` gains optional `note` (slug) and `note_body` (string) parameters with the same rules as the CLI.
- A new `memory_note` tool: input `id` or `slug`; output as `amr note`.
- `memory_search` needs no change (it already greps).

## Lifecycle

| Event | Entry | Note |
|---|---|---|
| `update <id>` | rewritten; keeps `note:` | unchanged |
| `supersede <id> "new"` | replacement inherits `note:` (as it inherits `verify:`); `--no-note` drops it | unchanged; still referenced |
| `supersede <id>` (no replacement) | moves to `archive/superseded.md` with its `note:` | now has no live referrer → orphan |
| `delete <id>` | removed | orphan if it was the only referrer |
| Entry expires | not injected; `dream --fix` drops it (`dedupeAndExpire`), unless a recent `amr used` renews it, as now | orphan once no live referrer remains |
| `dream` (report) | — | lists orphan notes and dangling pointers (`note:` naming a missing file) |
| `dream --fix` | dangling pointer: `note:` removed, change listed | orphan: `git mv notes/x.md archive/notes/x.md`, adds `archived: <date>` to frontmatter |

An archived note stays searchable with `amr search` (git grep covers `archive/`) and with `--history` after that. A later `amr note attach` to an archived slug moves it back to `notes/`.

"Live referrer" means a live entry (`allLiveEntries`, so not expired, not in archive/ or dreams/) whose meta has `note: notes/<slug>`. Expired entries don't count, so a note can't outlive its rule just because the rule is still in the file waiting for `dream`.

### Expiry default

Most entries carry the default 30-day TTL. If a note followed its entry's TTL, the reasoning would be archived on the same clock as the one-line rule, which defeats the point: a note is for knowledge that has proved worth keeping.

Proposed: **`--note` makes the entry durable unless `--ttl` is given explicitly** (a `--kind state` entry keeps its 2-day default). The bar for writing a note (the problem recurred, or it took real diagnosis) is the same bar as for `--durable`. To keep durable notes from going stale silently:

- `dream` reports notes whose `updated:` is older than 180 days (configurable in `amr.json`) as "review: still true?", listing the entries that point to them. It reports only; it never archives on age.
- `applies_to` in the frontmatter lets an agent check the note against the versions it's running.
- `amr note set` bumps the note's `updated:`. (`amr update` on the entry does not, so a note whose rule was reworded can still appear under "notes to review" until its body is refreshed.)

Rejected alternatives: following the entry's TTL (loses the reasoning after 30 days unless someone renews it), and a grace period for orphans (adds a second clock without fixing the first).

## Other touch points

- **Telling agents when to write one.** The digest hint covers reading. Writing needs the same guidance in every place agents learn how to use amr, or notes won't get written (the discovery problem a standalone KB would have had):
  - `cli/lib/rule-block.md` (the rules installed into hosts),
  - the shipped skill under `skills/`,
  - the digest footer comment (`To save durable memory: amr add ...`).

  Each gets one sentence: "When a pitfall recurred or took real diagnosis, save the rule with `amr add ... --note <slug> --body -` and put the symptom, exact error text, diagnosis and versions in the note." Keep the footer addition short; it counts against the budget.
- **recall** (PostToolUseFailure hook): notes are where exact error strings live. Phase 2: when recall finds no entry match, grep `notes/` for the error's distinctive tokens and surface the entries that point to matching notes, not the note text. Recall stays "only this project's entries".
- **coverage / review / triage**: unchanged; they work on entries.
- **`amr used <id>`**: unchanged. Reading a note via `amr note` does **not** count as use (same rule as search hits in CLAUDE.md).
- **Peers**: a peer's `notes/` comes along with its clone. `amr note <id>` resolves ids in peers read-only. Phase 2.
- **SPEC.md**: add a "Notes" section: the `note` key, the `notes/` directory, and the rule that files under `notes/` hold no entries. Also fix the "Cross-links" example, or the phase 0 fix, so the two agree.

## Phases

0. **Fix the `[[` exclusion.** Treat a bullet as an Index link only if the whole bullet is a link (`/^\s*-\s*\[\[[^\]]+\]\]\s*$/`), in `liveEntryLines`, `isEntry` (ids.mjs), `compactFile` and `dedupeAndExpire` (dream.mjs). dream's `collect` already matches only bullets that *start* with `[[` and needs no change. Add a test with SPEC's own cross-link example. Independent of notes; ship first.
1. **`memoryFiles` + `notes/` exclusion.** Replace the walkers, with tests that a bullet inside `notes/x.md` gets no id, isn't in `allLiveEntries`, isn't deduplicated or expired by `dream --fix`, and isn't indexed by `amr index` or `dream --fix`. Safe to ship alone: hand-written notes become safe even before the commands exist.
2. **`note:` key, `add --note`, `amr note`, rendering.** Includes the `supersede` carry-over and `memory_add` / `memory_note`.
3. **dream orphan/dangling report and `--fix` archiving.**
4. **recall over notes, peer resolution.**

## Tests

`npm test` per CLAUDE.md. In practice, run each `test/*.test.mjs` file separately with a timeout: a full `node --test` run has exceeded a 10-minute tool limit.

- `memoryFiles` excludes `notes/` and, by default, `archive/` and `dreams/`.
- A note's bullets: no ids from `amr ids`, not merged by dream, not in the Index after `amr index` or `dream --fix`.
- `add --note` writes both files in one commit; a second `add --note` with the same slug attaches without changing the body.
- `renderEntry` moves `note:` into the body; `clipEntry` keeps it; digest stays within `--budget`.
- `supersede` with replacement carries `note:`; `--no-note` drops it.
- dream: an expired-only referrer makes the note an orphan; `--fix` moves it to `archive/notes/`; a dangling pointer is removed.
- The secret check refuses a note body with a token-shaped string unless `--allow-secret`.
- `add --note` without `--ttl` writes a durable entry; with `--ttl 14` it doesn't.
- dream reports a note with `updated:` older than the threshold, and `--fix` leaves it in place.
- Phase 0: SPEC's `see [[team_structure]]` entry can be found by `supersede`, `used` and `findById`, expires through `dream --fix`, and an Index line `- [[x]]` is still not an entry.

## Open questions

1. **Flat `notes/` or scoped `notes/<project>/`?** Flat is simpler, and the pointing entry already carries `project:`. Scoped would let `link`/`unlink` and `policy private` cover notes. Proposed: flat for v1; revisit if private-project notes are needed.
2. **Should `note set` renew expiry?** Moot for the default (entries with notes are durable), but it matters for entries given an explicit `--ttl`. Proposed: yes, since rewriting the reasoning is a sign the rule is current. The alternative is to renew only on `update`.
3. **Digest hint wording.** `(note: amr note 8adf)` assumes the shell or MCP tool is available. Hosts wired only through rules files may need the file path instead. Check per host in `install`.
4. **Is durable-by-default right?** It trades the TTL's automatic cleanup for an age report that someone has to act on. If those reports pile up unread, notes go stale. An alternative is a long default TTL for entries with notes (e.g. 180 days, renewed by `used`), so neglect still ends in cleanup.
5. **Who writes notes?** v1 is explicit only. Should `reflect` be allowed to queue a note body with a proposal, so `review --apply` can create it? That stays consistent with "judge output goes to the review queue", but makes proposals much larger.
