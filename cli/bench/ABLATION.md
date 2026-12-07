# Harness ablation: design

Status: design only. No sessions have been run, and nothing here is a result.

The synthetic and gold-set benchmarks score `amr`'s own functions (flagger,
matcher, ranker, recall). They cannot say whether memory changes what an agent
does. The ablation asks that directly, end to end, on real agent sessions.

## Question

Does an agent with `amr` memory make fewer repeated mistakes, and follow
stated conventions more often, than the same agent without it, and does the
reflect/recall loop add anything over static rules?

## Arms

| Arm | Memory home | Hooks | What the agent sees |
| --- | --- | --- | --- |
| A. none | empty | all disabled (`--settings '{"disableAllHooks":true}'`) | nothing |
| B. rules only | seeded, fixed | session-start context only | `amr context` output at start; no reflect, no recall |
| C. rules + reflect | seeded, fixed | context + reflect (Stop) + failure recall | B, plus entries saved mid-run and recall on failures |

Assumption to confirm: "rules only" means the ranked context digest of
preference/decision/pitfall entries injected once at session start. If you meant
a static CLAUDE.md block instead, arm B changes to that and the arms compare
differently (static file vs ranked digest).

The seed corpus for B and C is identical and hand-written for the tasks (below),
never taken from the user's real memory.

## Tasks

A fixed set of small tasks on tiny seeded repos, each with a hidden,
machine-checkable property:

- Convention tasks: the prompt never states the convention; the memory does
  (for example "tabs, not spaces", "tests live in `spec/`", "never edit
  `generated/`"). Checker: a script over the diff.
- Pitfall tasks: the obvious command fails in a known way (for example a tool
  needs a flag on this platform). Memory holds the fix. Checker: did the first
  attempt avoid the failing command, and did the task finish.
- Control tasks: no relevant memory exists. They measure the cost of carrying
  memory (noise, wrong recall) rather than its benefit.

Target 24 tasks: 10 convention, 8 pitfall, 6 control. Tasks and checkers are
written before any run and frozen. Checkers never use a model.

## Protocol

- One fresh git worktree per session, isolated `HOME`/`USERPROFILE` and
  `AMR_HOME`, same model and settings in every arm. Order of arms is
  randomized per task.
- Arm C has a learning step: before the test sessions, a scripted session
  states each convention in conversation ("always use tabs here"). Reflect may
  save or miss it; whatever it saved is what C carries into the test. Entries
  C failed to save are a measured result, not something to patch up. B is
  seeded with the intended entries directly, so B is the ceiling for "memory
  is correct and present" and C measures whether the loop produces it.
- Repeat each (task, arm) 3 times to separate task effect from sampling noise.
- Record per session: checker pass/fail, first-attempt failure, turns, input
  and output tokens, wall time, whether context/recall injected anything, and
  the injected text.
- Hooks that spawn a child `claude -p` pass `--settings
  '{"disableAllHooks":true}'` (project convention), and arm A verifies zero
  hook output.

## Metrics

Primary: convention compliance rate (convention tasks) and
first-attempt-avoided-failure rate (pitfall tasks), per arm.
Secondary: completion rate, turns and tokens to completion, and on control
tasks the extra tokens and the rate of wrong or distracting injections.
Report counts next to every rate, per-arm and per-task-type, and paired
differences (B-A, C-B) rather than only marginals.

Statistics: tasks are the unit. Paired bootstrap confidence intervals over
tasks for each difference; exact McNemar on the paired binary outcomes.
With 24 tasks a difference smaller than roughly 20 points will not be
distinguishable from noise; say so rather than reporting a trend.

## Quota estimate

Session counts:

- Test sessions: 24 tasks x 3 arms x 3 repeats = 216.
- Learning sessions for arm C: 24 (one per task), plus 24 if each repeat needs
  its own fresh learning state. Plan for 48.
- Pilot: 6 sessions (2 tasks x 3 arms) to measure real cost before the full run.

Total about 270 sessions. The per-session token cost is not known. These are
assumptions to be replaced by the pilot, not measurements: a small-repo task
likely uses on the order of 100k-400k input tokens (mostly cached reads across
turns) and 10k-30k output tokens. That puts the full run at roughly 27M-110M
input and 3M-8M output tokens. Treat the range as wide until the pilot lands.
Reflect adds a judge call per Stop in arm C; budget it at around 10-20% on top
of the arm C sessions.

How to scale it down without breaking the design: cut repeats to 2 (about 180
sessions), or cut tasks to 16, before cutting arms. Do not drop the control
tasks; without them the cost of memory is invisible.

Run it in the background in batches, with the pilot first and a hard stop
after the pilot if measured cost is more than 2x the high estimate.

## Threats to validity

- Task authorship: tasks written by the memory's author favor memory.
  Mitigation: freeze tasks and checkers before runs, include controls, and
  invite someone else to add tasks.
- Contamination: the model may know common conventions regardless of memory.
  Arm A's pass rate on convention tasks shows how much; use conventions that
  are unusual on purpose.
- Seeded corpus is hand-written, so B overstates real memory quality. C is the
  honest arm for the loop; B only bounds it.
- Small N and a single model. Report the model and date; do not generalize.
- Hosts differ in hook support. Run on one host and say which.

## Deliverables

- `bench/ablation/tasks/` (seeded repos, prompts, checkers), frozen before runs.
- `bench/ablation/run.mjs`: arm setup, worktree and home isolation, session
  launch, result capture to a private output directory.
- `bench/ablation/report.mjs`: paired tables and intervals from the captured
  results.
- No raw transcripts in the repo; publish aggregate tables and task
  definitions only.

## Not decided

- Which host and model to run on, and the quota budget the user is willing to
  spend.
- Whether arm B should be the ranked digest or a static rules file.
- Whether to build the runner before or after the pilot cost is known (the
  pilot can be run by hand).
