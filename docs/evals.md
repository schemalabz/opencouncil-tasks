# Evaluations

Every LLM call a task makes is recorded, archived, and replayable. Evaluation is built on that: a **suite** runs a task's real code over a set of **cases**, scores each output against human truth, and a **comparison** of two runs says whether a change (a model, a prompt, a code path) is better, worse, or not distinguishable. **Failure modes** name the ways a task goes wrong, and their detectors run both in suites and after every production task.

Agents run all of it. People only create truth that a gate relies on, and decide what ships.

## Principles

- **Extend the framework, do not work beside it.** A measure belongs to a suite, a comparison to `eval compare`, a fault to a check, a judgement to a review batch. A script is for exploring; what you use twice moves in.
- **Every number can be made again.** It comes from a run and a command that anyone can repeat.

## How it works

Three loops share one archive. The diagrams name the commands; the sections below explain each piece.

### 1. Every LLM call is recorded

```mermaid
flowchart LR
    subgraph run["A task run (server, CLI, or an eval suite)"]
        T["task code<br/>(summarize, pollDecisions, …)"] --> A["aiChat()"]
    end
    A -- "live call" --> API[("Anthropic API")]
    A -- "call record:<br/>request, response, usage" --> S{{"telemetry sinks"}}
    S --> AR[("archive<br/>DO Spaces<br/>runs · blobs · responses")]
    S -.-> LF["Langfuse<br/>(trace viewer)"]
    S -.-> PH["PostHog<br/>(metrics, alerts)"]
    AR -- "replay: the recorded<br/>response for the same request" --> A
```

The archive is the source of truth; Langfuse and PostHog are views on it. A recorded run can be **replayed** call by call with no network: the same request gets the recorded answer, and any change to a request (prompt, model, schema) **misses** instead of getting a stale one. A replay can keep chosen phases live (`--live 'contributions:*'`), so a change to one phase is tested for the cost of that phase alone.

### 2. A change is evaluated before it ships

```mermaid
flowchart LR
    C[("cases<br/>evals/cases/ (git)<br/>input + expectations + tier")] --> R
    V["variant<br/>evals/variants/*.yaml<br/>or a code/prompt change"] --> R
    AR[("archive:<br/>recordings")] -- "replay what didn't change" --> R
    R["eval run"] --> RES["results<br/>per case, per field"]
    RES --> CMP["eval compare<br/>paired stats, clusters"]
    CMP --> G{"eval gate"}
    G -- "PASS" --> PR["PR with the evidence"] --> H(["a person merges"])
    G -- "FAIL / NEEDS_REVIEW" --> X(["stop, or review"])
```

A **case** is one input plus the expected value of each field, and each expected value has a **tier**: `adjudicated` or `imported` values come from a person and are what a gate trusts; `drafted` values are a recorded output, so they only say whether something **changed**. Cases are split once into `dev` (tune on it) and `holdout` (the gate reads it). `compare` reports per-field accuracy with confidence intervals that treat one body's cases as related, and names the clusters where regressions concentrate.

### 3. Production is watched, and what it finds becomes cases

```mermaid
flowchart LR
    P["production task run"] --> CK["post-task checks<br/>(failure-mode detectors)"]
    CK --> AR[("archive<br/>checks/")]
    CK --> PH["PostHog<br/>$ai_metric check:&lt;slug&gt;"]
    PH --> AL{"alert"} --> D["Discord"]
    AR --> HV["eval harvest<br/>monitoring · disagreement ·<br/>novelty · opencouncil signals"]
    HV --> CAN["candidates"] --> RB["review batch<br/>(a page a person answers)"]
    RB -- "eval review apply" --> REG[("cases and<br/>failure-mode registry<br/>(git, via PR)")]
```

A **failure mode** is a named way a task goes wrong (`evals/failure-modes/FM-*.yaml`) with a detector and labelled examples it must and must not fire on. Monitored modes run after every production task; their failures feed PostHog alerts, which post to Discord. What fires is harvested into candidates; a person settles them on a review page, and `apply` turns the answers into cases and detector examples.

### Ten-minute tour

```bash
npx tsx src/cli.ts runs list --task summarize --env production --since 30     # what ran, and what it cost
npx tsx src/cli.ts runs call <traceId> '#1' -p request -x                     # one call, prompts inlined
npx tsx src/cli.ts eval run summarize.contributions --variant production --split all --replay --no-live   # a suite, replayed for $0
npx tsx src/cli.ts eval checks backfill --since 365 --env production          # every detector over production history
npx tsx src/cli.ts eval sync --plan                                           # the alerts the registry defines
npx tsx src/cli.ts eval status                                                # review batches waiting on a person
```

### Testing a summarize change

1. Make the change on a branch (a prompt, a model in a variant file, a new phase).
2. `eval run summarize.e2e --variant production --split all --replay --no-live`: at $0 this proves the recordings still replay. A miss names the call whose request changed, which is the phase your change touches.
3. Run the suite for that phase with only it live, e.g. `eval run summarize.contributions --variant <yours> --split all` (it replays everything else), and the same for `production`.
4. `eval compare summarize.contributions <runA> <runB>`: which subjects changed, and how (identical, cosmetic, structural); the failure-mode fire rates for both.
5. For quality, not just change: `eval review build pairwise --suite summarize.contributions --run <runA> --run <runB>` and `eval review open <batchId>`; a person picks the better output, blind.
6. A prompt change makes the old recordings stale for every later call: re-record the cases' meetings with `eval task run summarize … --env development` and rebuild them with `eval cases from-run`.

## Access and setup

Production runs are recorded in production's archive bucket. Replaying them is how a change to a task is tested, so an engineer (and their agent) needs read access to it before anything else.

### Getting access

Archive access is for the team only; an outside contributor works [without access](#without-access). A team member asks an admin of the Schema Labs DigitalOcean account for a **Spaces access key** with two grants:

| Bucket | Grant | What for |
| --- | --- | --- |
| `opencouncil-tasks-archive` | Read | Production's runs and response cache. Never written by engineers. |
| `opencouncil-tasks-eval` | Read/Write | The team's bucket: what engineers publish. |

*For the admin:* DigitalOcean console → Spaces Object Storage → Access Keys → Create Access Key → limited access, the two buckets with the grants above, named after the engineer. Send the key and secret privately. Production and staging servers keep their own keys.

### Setting up

In `.env` (the full list is in `.env.example`):

```bash
ARCHIVE_URL=file://./data/archive        # your archive: everything you run is written here
ARCHIVE_READ_URLS=s3://opencouncil-tasks-eval,s3://opencouncil-tasks-archive
ARCHIVE_PUBLISH_URL=s3://opencouncil-tasks-eval
ARCHIVE_S3_ENDPOINT=https://fra1.digitaloceanspaces.com
ARCHIVE_S3_KEY=…                          # the key above
ARCHIVE_S3_SECRET=…
TELEMETRY_SINKS=archive                   # Langfuse and PostHog are production's
ANTHROPIC_API_KEY=…                       # your own, from console.anthropic.com
```

Then check it:

```bash
npx tsx src/cli.ts eval archive selftest
```

Every line should read ✓, including `s3://opencouncil-tasks-archive refuses writes`. A ✗ prints its fix. `scripts/archive-storage.sh shared` rehearses the same setup offline on a local storage server (`eval "$(scripts/archive-storage.sh env-shared)"`).

### Without access

Typecheck, unit tests, live `eval task run` with a request file, and `file://` archives all work without a key. Production's runs can't be read or replayed. **An agent without access stops and reports the access it needs.** Langfuse traces are not a substitute: they hold a summary of each run's input and are never replayable, and a script that fetches or replays recordings duplicates what `eval task run --cassette` does.

### Where runs are recorded

| | Archive | Langfuse | PostHog |
| --- | --- | --- | --- |
| Holds | every call's full request and response, the run's input and result | each call's prompts and output, the run's input as a summary (scalars and counts) | each call's messages (system prompt as a hash), tokens, cost; check verdicts |
| Since | Oct 30, 2026 for production | Aug 14, 2026 | – |
| Replayable | yes | no (`eval archive import-langfuse` copies traces in, still not replayable) | no |
| For | replay, `runs`, evals | reading a trace | metrics and alerts |

The archive is read in layers: your own archive first, then each of `ARCHIVE_READ_URLS` in order. Writes only ever go to your own. Inside an archive, runs sit under their environment: `production/`, `staging/`, `development/` (`eval task run`), `eval/` (suite runs).

### Publishing

What you run stays on your machine until you publish it. Publish:

- the runs a PR cites as evidence, so a reviewer can open them: `eval publish <suite> <runId…>`, or `eval publish --trace <traceId…>` for single task runs;
- a review batch a colleague should see, or a PR cites: `eval publish --review <batchId>`. A published batch is for reading: the person who built it answers it, and publishes it again to share the answers;
- the recording a committed case replays. `eval cases from-run` does this itself: a recording only your machine holds is published before the case is written.

Everything else stays local. Publishing copies a task run complete (its run file without the callback token, the blobs and responses it needs) and records who first published it and when; repeating it copies only what changed.

### Testing a change against production runs

1. Find runs: `runs list --task <task> --env production --since 14`. `runs show <traceId>` lists its calls and their labels.
2. Baseline, $0: `eval task run <task> --cassette <traceId> --replay` reproduces production's run from its recording (the recorded request is used; no request file needed). This playbook is for tasks whose work is LLM calls: a cassette answers only those, so a run with none to replay (transcribe and the other media tasks, a run imported from Langfuse) is refused rather than run live.
3. Your change on a branch, live only where it changed: `eval task run <task> --cassette <traceId> --replay --live '<label>:*' --budget-usd 2`, e.g. `--live 'speaker-identification:*'` for fixTranscript. A live call is a fresh sample (only the decision readers serve a stored answer to an unchanged request; `--no-cache-read` stops that too). A second fresh sample on the base commit tells a change from sampling noise.
4. Read what changed with `runs call <traceId> '<label>' -p response` on both sides. More than a few runs: for a suite with `cases from-run` (`summarize.*`, `agenda.*`, `fix.transcript`), `eval cases from-run <suite> <traceId…>` makes them cases, then `eval run <suite> --variant production --split all --replay --live '<label>:*'` on both commits and `eval compare`. `fix.speaker-id` cases come from `eval cases from-meeting` instead and run live on the meeting's current transcript, not on a recording.
5. `eval publish` what the PR cites, and name the run ids in it.

If `selftest` says production's bucket can't be read: stop here and ask for access.

## The pieces

| Piece | Lives in | What it is |
| --- | --- | --- |
| Call record | archive `calls/…` | One per `aiChat` call: the sanitised request, its `cacheKey`, the full response, usage, model served. |
| Response store | archive `responses/…` | Immutable recordings by `cacheKey`. Serves `cache: 'use'` call sites and replays. |
| Run | archive `traces/<traceId>` | One task execution: input, every call, result. Written by the archive telemetry sink in every environment. |
| Case | `evals/cases/<suite>/*.json` | One input plus per-field expectations, each with a truth tier. Split `dev` or `holdout`, assigned once from a hash and never changed. |
| Suite | `src/evals/suites/` | How to build a task request from a case and how to score its output. |
| Variant | `evals/variants/*.yaml` | What to change: per-label model, effort or max-tokens overrides. `production` changes nothing. |
| Gate | `evals/gates/<suite>.yaml` | The thresholds a variant must meet against the baseline to ship. |
| Failure mode | `evals/failure-modes/FM-xxxx-*.yaml` | A named way to go wrong, its boundary, a detector, and cases the detector must and must not fire on. |
| Candidate | your archive, `candidates/<suite>/…` | A proposed case value or failure-mode occurrence, with the signal that produced it. Reaches git only through a review batch. |
| Review batch | your archive, `reviews/<batchId>/` (`eval publish --review` shares one) | Items for a person to settle (`batch.json`), the page (`page.html`) and the submitted decisions (`results.json`). `open → submitted → applied`. |

### Truth tiers

| Tier | Who wrote it | Used for |
| --- | --- | --- |
| `adjudicated` | A person read the source and settled the value. | Gates |
| `imported` | A person's earlier work in production (a link, a correction). | Gates |
| `drafted` | An agent, or two readings that agreed. | Regression only: a change against the baseline, never a claim of correctness |
| `contested` | Readings disagree and nobody has settled it. | Nothing until reviewed |

Holdout scores are hidden by default (`--show-holdout` reveals them). Tune on dev; let the gate read holdout.

## Run a task once

```bash
npx tsx src/cli.ts eval task run <task> --request req.json --env development --budget-usd 2
npx tsx src/cli.ts eval task run <task> --cassette <traceId> --replay                      # replay a recorded run's LLM calls, its own request
npx tsx src/cli.ts eval task run <task> --request req.json --override 'decision-reading.model=claude-haiku-5-5'
```

`scripts/build-task-request.ts` builds a request for any task from the public opencouncil API. `scripts/verify-replay.sh <task> <request>` records a live run, replays it with no network, diffs the results and checks that a model change misses the recording. A run that swallowed a replay miss or hit its budget fails, even when the task itself caught the error.

## Compare a change

```bash
npx tsx src/cli.ts eval run decisions.reading --variant production --split all --reps 2
npx tsx src/cli.ts eval run decisions.reading --variant haiku-5-5  --split all --reps 2
npx tsx src/cli.ts eval compare decisions.reading <runA> <runB>
npx tsx src/cli.ts eval gate decisions.reading <runA> <runB>
```

Runs go to `.eval-runs/<suite>/<runId>/` and the archive. `--reps` takes fresh samples (cache reads are off for live suite runs). `--replay` serves a run from recordings with `--live <glob>` keeping chosen labels live, which is how a prompt change to one phase is tested without paying for the others. A phase suite keeps its own labels live unless told otherwise; `--replay --no-live` serves every call from the recording ($0), and a variant that changes a request then shows up as a replay miss in `errors.jsonl`, never as a scored row. `--resume <runId>` continues an interrupted run. The runner refuses a row whose served model differs from the one requested. `eval report <suite> <runId>` prints a suite's own summary of a run where it has one.

`compare` pairs rows by case and repeat (item fields such as `subject[#3 …]` pool into one family, `subject`, whose units are case × item): per-field accuracy with exact McNemar tests, cluster bootstrap intervals (cases from one body are not independent), Holm correction, and the clusters where regressions concentrate. `gate` applies the suite's thresholds and names what failed. A gate never passes on drafted values alone: with no human-tier holdout values it prints `NEEDS_REVIEW`, as it does while fewer cases carry them than the gate's `minHumanHoldoutCases`. A human-tier holdout unit that A scored and B did not (B errored, was truncated or left it unscored) fails the gate: pairing would otherwise drop exactly the cases B breaks. A run scored against expectations its cases no longer hold (a value corrected or a tier changed since; its manifest's `caseSetSha` covers each case's id, split, and expected values with their tiers) prints `NEEDS_REVIEW`: re-run it against today's cases. So does an unfinished run (its manifest's status is not `complete`). A case counts as right only on a strict majority of its repeats.

## Add a case

A case earns its place when it can break the task in a way no existing case covers. Write the file by hand, or build it from a recorded run (`eval cases from-run`), a meeting (`eval cases from-meeting`), people's corrections (`eval harvest --source opencouncil`) or a review batch (`eval review apply`); `eval lint` checks the schema, that splits never change, and that human tiers carry who and when. Drafted expectations are fine to add freely; a gate only reads human tiers.

## Add a failure mode

1. Copy an `FM-*.yaml`, give it the next id, a slug, a definition and a boundary (what it is *not*). `suite` may list several suites (`[summarize.context, agenda.context]`) when one detector serves them all.
2. Write the detector (`src/evals/checks/`) and its cases: `must-fire`, `must-not-fire`, and honestly labelled `known-miss` / `known-false-alarm`. `npm test` runs them all; a known miss that starts passing fails the test until it is relabelled. A detector's `unknown` never counts as staying silent; a case whose input it must decline to judge (out of scope, unreadable) says `"expect": "unknown"`.
3. Measure before alerting: `eval checks backfill <slug> --since 90 --env production` reports the fire rate over archived runs, and why the rest were `unknown`.
4. `eval calibrate <slug> [--json]`: TPR/TNR over the detector cases (known misses count as occurrences, known false alarms as non-occurrences) and the archive's `mode-examples` answers. A judge is only read from its recordings, never called.
5. Promote `status` to `confirmed` (or `guarded` once a fix lands). Monitored statuses run after every successful task.

## Review: candidates become truth

```bash
npx tsx src/cli.ts eval harvest --source monitoring --env production --since 14     # failed checks → candidates
npx tsx src/cli.ts eval harvest decisions.reading --source disagreement --run <runId> # run vs drafted/contested values
npx tsx src/cli.ts eval harvest --source novelty --env production --since 90 --dry-run  # inputs unlike every case
npx tsx src/cli.ts eval harvest --source opencouncil --signals <file>                 # people's corrections → imported cases (below)
npx tsx src/cli.ts eval candidates
npx tsx src/cli.ts eval review build mode-examples --signal check:context_disclaimer_preamble
npx tsx src/cli.ts eval review open <batchId>             # person: the page, with the archived source beside each item
npx tsx src/cli.ts eval review submit <batchId> <file>    # or: a results file downloaded from the page
npx tsx src/cli.ts eval review apply <batchId>            # agent: case / detector-case files, lint, PR body
npx tsx src/cli.ts eval status                            # batches waiting on a person or on the agent
```

| Kind | The person decides | `apply` writes |
| --- | --- | --- |
| `label-confirm` | Confirm, correct, or can't tell, per proposed value | `adjudicated` values (`contested` with a reason for can't tell); new cases get their split here |
| `disagreement` | Which of two values is right, blind and in random order | The chosen value, `adjudicated` |
| `mode-examples` | Whether each flagged call is an occurrence of the mode | `must-fire` detector cases (a "no" becomes `known-false-alarm`) |
| `pairwise` | Which of two runs' outputs for one field is better, blind and in random order | Preference records in the archive (`preferences/<suite>/<batchId>.jsonl`), never case values |

A pairwise batch is built from two runs of a suite, not from candidates: `eval review build pairwise --suite <suite> --run <baseline> --run <candidate>`. It holds the fields where the two outputs differ, sampled up to `--limit`.

A suite gives each pairwise item three things (`PairwiseView`): the parts that differ, the parts both runs share, and what the outputs were made from. The page puts the differing parts side by side, shows the shared parts once (closed), and puts the evidence beside them. For the summarize suites the evidence is the speech tagged to the subject, read from the recorded request: every speaker has one colour in the speech and in both texts, and a row of chips shows each speaker's share of the speech and whether A and B name them. The speech is what either run tags to the subject; when the two runs tag differently (a Phase 1 change), a turn that only one of them tags is marked `A only` or `B only`. A subject's context is written from a web search, so `summarize.context` items show the recorded search call instead. The requests are in the archive that recorded the runs; when the batch is saved in another archive, name it: `--recordings s3://<bucket>` (`eval review open` then reads the items' sources from there too). `--only <file>` builds the batch from a list of items (`[{ caseId, title }]`), so a person reviews the same pairs that AI judges were given and the two can be compared item by item; a list is taken whole, while a batch without one is a sample of `--limit` items (default 30). `--language el` keeps only the cases whose recorded request is in that language, for a reviewer who reads no other. The build prints what it left out: a case whose recording it could not read, and how many differing items the limit cut.

A reviewer can attach one-key reasons to a choice (more complete, more accurate, more neutral, clearer), and the page records the time each item was on screen. A batch of 12 items or more shows three early items a second time near the end with the sides swapped. `apply` keeps those repeats out of the preferences and prints how many got the same preference both times, with the reasons and the median time.

The page shows one item at a time, for every kind, with its evidence beside it (or one key away, `e`, where the judged texts need the width). `eval review open <batchId> --render` writes an older batch's page again with the current page code. The page is one file: opened from disk it downloads the results; served by `eval review open` it also submits them and shows the archived PDF or the call's prompts and response. `apply` only writes the working tree and refuses a batch whose case changed since it was built; merging the PR is the confirmation. A suite proposes values only where it can state them in the case's own shape (`labelValue`; extraction: `subject`, `mayor`, `presidedBy`, `decisionAttendance`).

A monitoring or novelty candidate on a decision call carries the case it would make (`caseFromCall`): the document is found in the run's result by decision number (or its extraction's match), clustered by city and the body it states, with the call's answers as proposals, so `label-confirm` takes it. Readings production normalised away (`notADecision`) name no document and stay occurrences only. `--all-statuses` harvests candidate modes' fires (recorded with `eval checks run --all-statuses --record`).

Novelty is deterministic: a decision call whose city, or whose body in a covered city, no case has; a decision number shaped unlike its cluster's (digit runs → 9, letter runs → a); a summarize run from a city with no case. One candidate per city (or cluster and shape), counting the calls.

## Imported truth from opencouncil

People's corrections in opencouncil are `imported` truth with no review. opencouncil's `scripts/export-eval-signals.ts` (on its `feat/eval-signals` branch until it is merged) reads them from a **local copy** of its database (it refuses any URL that is not a socket or loopback host, and never reads `DATABASE_URL`) and writes JSONL signals `{kind, action, ids, before, after, by, at, evidence}`; `--contexts` adds what a case is rebuilt from (the meeting's poll request, its public payload, the fixTranscript request).

```bash
# in opencouncil
npx tsx scripts/export-eval-signals.ts --db 'postgresql://reader@localhost:5495/<db>?host=/tmp/<socket>' --out .eval-signals/s.jsonl --kinds decision-link --contexts
# here
npx tsx src/cli.ts eval harvest --source opencouncil --signals .eval-signals/signals/s.jsonl
```

Harvested cases go to `.eval-signals/cases/<suite>/` (gitignored), which every case lookup reads beside `evals/cases`; once reviewed they move into `evals/cases/` with the rest. Harvesting again, like `cases from-run` and `from-meeting`, keeps a case's split, history, tags and every value a person settled; a fresh value replaces a settled one only when a person settled it later. Only writes a person makes count:

| Signal | Stored as | Why it is a person's |
| --- | --- | --- |
| `decision-link` accept / assign / override | `Decision` with no `taskId`, backed by a `DecisionCandidate` | `assignCandidate` (the decisions page) creates it without a task; the candidate keeps the pipeline's suggestion, so suggestion = subject is an accept, a different subject an override |
| `decision-link` manual | `Decision` with no `taskId` and no suggestion | the decisions PUT route (`upsertDecision`) |
| `decision-link` dismiss | `DecisionCandidate.dismissedAt` | only `dismissCandidate` and the admin conflict dismissal write it |
| `speaker-tag` | `SpeakerTag.personSetBy = 'user'` | `assignSpeaker`, or the 2026-10-02 backfill of tags edited after import |
| `utterance-edit` | `Utterance.lastModifiedBy = 'user'`; `before` from the preceding fixTranscript request | only `editUtterance` writes `'user'` |

Left out: a decision a task made (`taskId` set) and an admin's reassignment (it keeps the holder's `taskId`, so it cannot be told apart). A decision created in the same instant as another is a bulk write: kept, flagged `ids.bulk`, since an admin's reviewed bulk add is a person's decision. Deleting a `TaskStatus` nulls its decisions' `taskId`, which would make a task's link look like a person's; that risk is not measured. A person's link marks where the pipeline needed help, so imported matching values are harder than the meeting's other links: read recall on them as recall on the hard cases.

## Monitoring

After each successful non-eval task, the server runs the code detectors of every `confirmed`, `guarded` and `regression` mode over the run. Verdicts go to the archive (`checks/<env>/…`), to Langfuse as boolean scores named by slug on the trace, and to PostHog as `$ai_metric` events named `check:<slug>`, each only when `TELEMETRY_SINKS` names it. Alerts are defined on those in PostHog.

`eval sync --plan` lists the platform objects the monitored modes need (a Langfuse BOOLEAN score config per slug, a PostHog insight `check:<slug>` and alert `check:<slug> alert`, from the structured part of the entry's `alert:` text) against what Langfuse and PostHog hold: create, update, up to date, orphaned, manual. It reads PostHog through HogQL's `system.insights`/`system.alerts`, so a query-scoped key is enough; `--data` also prints the last intervals of each insight's query, before the insight exists.

`eval sync --apply` prints the plan, asks (or takes `--yes`), then writes only what it manages, and a second run has nothing to write:

- **Langfuse**: creates missing score configs. Never updates, archives or deletes one (a config that differs is a manual item).
- **PostHog**: creates insights whose description carries `Managed by eval sync … [eval-sync <fingerprint>]`, and updates them when the registry's query changes; creates and updates the alerts that watch those insights (subscribed: the key's own user). An insight or alert with the name but not the marker is left alone and listed as manual. Needs the key scopes `insight:write` and `alert:write`; a missing scope (preflight) or any 401/403 stops that platform's writes.
- **PostHog destination**: with `DISCORD_ALERT_WEBHOOK` set, one destination, `check alerts → Discord`, posts every firing `check:*` alert to Discord (scope `hog_function:write`). The webhook stays in the environment: only its hash is in the fingerprint. `--test-destination` sends a sample alert through it.
- Nothing is ever deleted: orphaned objects are listed for a person. `--only langfuse|posthog` limits both plan and apply.

Every alert reads the last completed hour, so an "any fail" alert reports within about 70 minutes. Langfuse alerts have no API and are set up by hand.

```bash
npx tsx src/cli.ts eval checks run <traceId> [--all-statuses] [--record] [-v]
npx tsx src/cli.ts eval telemetry verify <traceId> --wait 600   # every call reached Langfuse and PostHog
npx tsx src/cli.ts eval sync --plan [--data]                    # platform mirrors of the registry, read-only
npx tsx src/cli.ts eval sync --apply [--yes] [--only posthog]   # write what eval sync manages
npx tsx src/cli.ts eval sync --plan --test-destination          # a sample alert through the Discord destination
npx tsx src/cli.ts runs call <traceId> '#1' -p request -x       # one call, prompts inlined
```

## Configuration

| Variable | Purpose |
| --- | --- |
| `ARCHIVE_URL` | Where this process writes: `s3://bucket` or `file:///path`. Unset, a server archives nothing and stores no responses (it must not fill its own disk); `eval` commands then default to `archive/` under the data dir. `ARCHIVE_S3_ENDPOINT` / `ARCHIVE_S3_KEY` / `ARCHIVE_S3_SECRET` for S3-compatible storage. A server without `ARCHIVE_READ_URLS` falls back to its `DO_SPACES_*` media key; an engineer never uses that key for the archive (it can write production's bucket): get an archive key instead ([Getting access](#getting-access)). `scripts/archive-storage.sh start` runs a local storage server. |
| `ARCHIVE_READ_URLS` | Comma list of archives read beneath `ARCHIVE_URL` and never written (see [Setting up](#setting-up)). Needs `ARCHIVE_S3_KEY`. Empty means none: work offline. |
| `ARCHIVE_PUBLISH_URL` | Where `eval publish` and `eval cases from-run` share runs: the team bucket. |
| `TELEMETRY_SINKS` | Comma list of `archive`, `langfuse`, `posthog` (default: all three; each is a no-op without its credentials). Engineers use `archive`: Langfuse and PostHog hold production's traces and alerts. |
| `LANGFUSE_*` | See [observability.md](./observability.md). |
| `POSTHOG_PROJECT_TOKEN`, `POSTHOG_HOST` | PostHog ingestion (the `phc_` token). `eval sync` and `eval telemetry verify` also need `POSTHOG_PERSONAL_API_KEY`, `POSTHOG_PROJECT_ID`, `POSTHOG_API_HOST`. |
| `DISCORD_ALERT_WEBHOOK` | The Discord webhook `eval sync` points the PostHog alert destination at. |

## Suites

- `decisions.reading` — session date, decision number and body read off page 1. Scoring and labelling conventions: [decision-reading-eval.md](./decision-reading-eval.md).
- `agenda.meetingRecord` — an invitation's meeting record (`kind`, `urgent`, `sessionNumber`, `format`), read by the backfill reader `extractAgendaMeetings` (Sonnet, first pages, as `read-meeting-records`); processAgenda reads the record in its own Opus call with the subjects, which this suite does not measure. A case is a row of opencouncil's meeting-record export: a hand label with the quote each value rests on (`evidence`), `adjudicated`, or `contested` where the labeller marked low confidence. The labelled cases are kept in the private case root until they get their own PR. null is a value (no session number printed). `eval report` prints per field equal / wrong value / missed, over human-tier and over all labels. About $0.03 per case live.
- `decisions.extraction` — attendance, votes and subject extracted from the minutes. Needs the conventions text production sends (`--hints-file`). Conventions: [decision-extraction-eval.md](./decision-extraction-eval.md).
- `decisions.matching` — a meeting's decision window (its poll request, links hidden) through phase-0 reading, partition and the resolvers. `link[<subjectId>]`: a person's link (`imported`), the task's own or no link (`drafted`); `reject[<ada>]`: a dismissed candidate must not be proposed again. Readings replay from recordings (an unrecorded one is read once); the resolvers stay live. `eval report` prints recall and precision. About $0.1–0.3 per meeting live, resolvers alone ~$0.03.
- `fix.speaker-id` — speaker identification from the transcript text, one meeting per case (`eval cases from-meeting fix.speaker-id <city/meeting | payload.json>`, or harvested). `speaker[<tagId>]`: a reviewer's tag is `imported`, an untouched voiceprint match `drafted`. Variant `params`: `anchor`, `roster`, `chunkChars`; `eval report` prints the backtest tables ([speaker-identification-backtest.md](./speaker-identification-backtest.md)).
- `summarize.contributions`, `summarize.context`, `summarize.e2e` — a case is a recorded summarize run (`replay: <traceId>`; its archived input is the request), cluster = city. `eval cases from-run <suite> <traceId…>` writes one. The phase suites replay the recording with only their own labels live (`contributions:*`, `subject-context-search:*`); `e2e` runs every phase live unless given `--replay --live`. Each subject is scored against the recording's own output (`drafted`) with the `runs compare` verdicts: `identical` and `cosmetic` agree, `structural` disagrees, a lost subject is missing; `extra` disagrees when the output holds subjects the recording didn't (invented or duplicated). **These scores measure change against the recording, not correctness**: a structural change can be an improvement, which is what `pairwise` review is for. Cost: replaying everything is free; contributions live is about $0.1–1 per meeting.
- `summarize.batches` — Phase 1 and the subject merge alone (subjects, descriptions, utterance tags), for a change to the batch prompt or model, which makes every later recording miss. Same cases and verdicts as the suites above, but a recorded subject is expected without its contributions and context, which this suite never writes. A variant's `params.additionalInstructions` is appended to the batch prompt.
- `agenda.extraction` — processAgenda's extraction phase alone (agenda document → items, through `extractAgenda`; no enrichment runs). Each item, matched by section and number and then by title, is `identical`, `changed` (which of `title`, `number`, `section`, `kind` differ) or missing; `extra` disagrees when the output holds items the recording didn't. The document is downloaded from the request's `agendaUrl` on every run.
- `agenda.context` — processAgenda's subject context search, scored exactly as `summarize.context`; the context failure modes (FM-0001, FM-0002) list both suites, so one detector checks both.
- `fix.transcript` — fixTranscript's text corrections alone (`transcript-fix`, through `correctTranscript`; the speaker identification that reads them is not run). One field per utterance of the request, `utterance[<utteranceId>]`, agreeing only when the output's text equals the expected text once whitespace and Unicode form are normalised; the detail gives the normalised edit distance and whether a miss moved toward the expected text from `before`. A run recorded without a meeting needs `eval cases from-run fix.transcript <traceId> --meeting <cityId/meetingId>`.

All three take their cases from recorded runs (`eval cases from-run`) and replay them with only their own labels live, like the summarize phase suites. **Their expectations are the recording's own output, tier `drafted`: change against the recording, not correctness**, and their gates print `NEEDS_REVIEW` until human-tier holdout cases exist.

### What's needed for gate-grade cases

`evals/gates/agenda.extraction.yaml` and `evals/gates/fix.transcript.yaml` are only meaningful once each suite has at least five holdout cases carrying human-tier values (`minHumanHoldoutCases: 5`). Those values come from people's corrections in opencouncil, imported as `imported` expectations with `by`, `at`, `source` and `signal` (the opencouncil signal source):

| Suite | opencouncil signal | Becomes |
| --- | --- | --- |
| `fix.transcript` | `UtteranceEdit` rows with `editedBy = 'user'`: `beforeText` → `afterText` of one utterance, by `userId` | `utterance[<utteranceId>]` = `{ text: afterText, before: beforeText }`, tier `imported`, `by` the user, `at` the edit's `createdAt`, `signal` the edit id. Only edited utterances carry it; the rest of the case stays `drafted`. Rows with `editedBy = 'task'` are the task's own output and never count. A forced re-transcribe deletes edit history, and the segment editor writes no `UtteranceEdit` yet, so edits made there are invisible. |
| `agenda.extraction` | Subjects a person edited, added or deleted after processAgenda wrote them (`agendaItemTitle`, `agendaItemIndex`, `agendaSectionIndex`/`Title`) | `item[<position> <title>]` = the edited item (`{ number, section, title, kind, name }`), tier `imported`; a deleted item drops out and a person-added one becomes a new expected item, so `extra` and missing are judged against people's list. **opencouncil records no provenance for subject edits today** (`Subject` has only `updatedAt`, no editor, no before/after), so there is no signal to import yet: it needs a subject-edit record (who, when, before, after) in opencouncil first. Until then this suite's truth comes from review batches over the agenda PDFs. |

A case keeps its recorded run as the replay cassette either way: the request is the run's archived input, and only the expectations change tier. The case schema already takes these values (a unit test drives a synthetic imported `UtteranceEdit` through `compare` and the checked-in gate).
