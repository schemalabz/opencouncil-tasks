# Contributing to opencouncil-tasks

## Development Setup

**Nix (recommended):**

```bash
nix develop
npm install
npm test
```

**Docker:** See [README.md](./README.md) for container-based setup.

**Evals and production runs:** testing a change to an LLM task replays production's runs, which needs an archive key: see [docs/evals.md#access-and-setup](./docs/evals.md#access-and-setup).

**Manual:**

```bash
npm install
npm run dev
```

**Storage ports:** `npm run dev` and `scripts/smoke.sh` each start a local storage server. It uses eight ports: the first port to the first port + 3, and the first port + 10 to the first port + 13. The first port is 9100 for `npm run dev` and 9150 for `scripts/smoke.sh`. Both stop with an error when one of these ports is in use, for example by a second checkout. Set `STORAGE_PORT` to choose a different first port:

```bash
STORAGE_PORT=9300 npm run dev
```

## Project Structure

```
src/
├── tasks/*.ts          # Each file exports a task made with defineTask
├── tasks/utils/        # Shared pure logic (parsing, formatting, filters)
├── lib/                # Service clients (database, APIs, external tools)
├── types.ts            # Shared type definitions
├── utils.ts            # General-purpose pure utilities
└── pipeline.ts         # End-to-end task orchestration
```

## Testing

### Philosophy

Test contracts, not wiring. Pure functions that parse, format, transform, or compute have stable input→output contracts worth verifying. Orchestration code that glues services together changes often and is better validated by integration or manual testing.

### Decision Rules

**DO test:**

- Stateless pure functions: parsing, formatting, string construction, math, data transforms
- Any function whose correctness can be verified with `f(input) === expectedOutput`
- Pipeline orchestration — via dependency injection with stubbed tasks (see pattern below)

**DO NOT test (in unit tests):**

- Anything that touches the filesystem, network, or spawns processes (e.g. ffmpeg)
- Express routes, external API calls, database queries
- These are covered by the smoke test instead (see below)

**When adding a new pure function** that is file-private, export it so it can be tested.

### Conventions

- **Test runner:** Vitest
- **File location:** Colocated — `foo.ts` → `foo.test.ts`
- **Imports:** Use `.js` extensions (ESM requirement)
- **Type checking:** Run `npm run typecheck` — Vitest skips type checking for speed, so `tsc --noEmit` catches errors that tests won't
- **Structure:**
  ```ts
  describe('functionName', () => {
    it('describes expected behavior', () => {
      expect(myFn(input)).toEqual(expected);
    });
  });
  ```
- **Pipeline / orchestration tests:** Use the `createPipeline(deps)` factory to inject stub tasks. Each stub is a `vi.fn(async () => cannedData)`. This lets you test ordering, data flow, and error propagation without real I/O. Follow this pattern for any future pipeline or orchestration function.
- **Parameterized tests:** Use `it.each` for input/output tables
- **Commands:**
  ```bash
  npm test                              # unit tests (single run)
  npm run test:watch                    # unit tests (watch mode)
  npm run typecheck                     # type checking (catches errors vitest misses)
  npx vitest run --reporter=verbose     # verbose output
  ```

### Smoke Test (End-to-End)

The smoke test runs the full pipeline against a real YouTube video, exercising downloads, external AI services (ElevenLabs Scribe, Pyannote), storage (a local SeaweedFS server), and the callback server.

```bash
# Fully automated — starts the storage server + ngrok, runs pipeline, validates result, cleans up
./scripts/smoke.sh

# Custom video
./scripts/smoke.sh "https://youtube.com/watch?v=..."

# Save full output
./scripts/smoke.sh -O result.json
```

**Prerequisites:**
- Nix dev shell (`nix develop`) — provides weed (SeaweedFS), ngrok, node, npm
- ngrok authenticated (`ngrok config add-authtoken <token>`)
- `.env` with API keys for ElevenLabs, Pyannote

The script handles everything else: starts the storage server with a fresh data directory, opens an ngrok tunnel, configures env vars, runs the pipeline, validates the result shape, and tears down services on exit.

Run this after significant pipeline changes or when onboarding to verify the full stack works.

### What's Currently Tested

**Unit tests** (fast, no network, run in CI):

- **`src/utils.test.ts`** — `IdCompressor`, `validateUrl`, `validateYoutubeUrl`, `formatTime`
- **`src/tasks/downloadYTV.test.ts`** — `getVideoIdAndUrl`, `formatBytes`, loudnorm helpers, `parseVideoStartShift`, `parseFrameSeconds`, `isVideoStartShifted`, `buildRewriteArgs`, `parseVideoInfoOutput`, `isCachedMediaFor`, `downloadUntilComplete` (livestream retry loop, fake clock + injected deps)
- **`src/tasks/generateHighlight.test.ts`** — `mergeConsecutiveSegments`, `bridgeUtteranceGaps`
- **`src/tasks/utils/mediaOperations.test.ts`** — `normalizeUtteranceTimestamps`, `getPresetConfig`, `generateSocialFilter`, `generateBlurredMarginFilter`, `generateSolidMarginFilter`, `downloadFile`
- **`src/tasks/pipeline.test.ts`** — pipeline orchestration via `createPipeline(deps)` with stubbed tasks (happy path, Spaces skip and in-place overwrite, progress stages, error propagation, data flow)
- **`scripts/local-storage.test.ts`** — start and stop of the local storage server, by `local-storage.sh` and `archive-storage.sh`, and the end of `dev.sh` and `smoke.sh` on a signal, with stubs in place of SeaweedFS, ngrok and the program

**Smoke test** (slow, requires network + API keys, run manually):

- **`scripts/smoke.sh`** — full pipeline end-to-end: YouTube download → ffmpeg → storage upload → Pyannote diarization → Scribe transcription → result validation

### What We Explicitly Skip (in Unit Tests)

- **FFmpeg execution** — requires binaries and real media files
- **HTTP downloads** — network-dependent, flaky
- **Express routes** — integration-level concern
- **External API calls** — requires credentials and live services

## Commits & PRs

- Atomic commits — each one builds and passes tests on its own
- Conventional commit prefixes: `feat:`, `fix:`, `refactor:`, `test:`, `chore:`, `docs:`
- Short subject line, blank line, explanatory body when non-trivial
- Rebase onto `main`, no merge commits
- **Fixing a previous commit** (e.g. after code review): use `git commit --fixup <sha>` then `GIT_SEQUENCE_EDITOR=: git rebase -i --autosquash <sha>~1` to squash the fix into the original commit cleanly. Set `git config --global rebase.autoSquash true` to make this the default for interactive rebases.
- For the broader contributor workflow (PRDs, issue creation), see the main [opencouncil CONTRIBUTING.md](https://github.com/opencouncil/opencouncil/blob/main/CONTRIBUTING.md)

## Documentation (`docs/`)

Task documentation lives in `docs/<taskName>.md`. These docs supplement the code — they should capture things that **aren't obvious from reading the source**.

**Do include:**
- High-level flow (mermaid diagrams work well)
- Input/output contract (types, key fields)
- Design decisions and non-obvious "why" — e.g. why IDs are compressed, why subjects merge across batches
- Concepts that span multiple files and aren't clear from any single one

**Do not include:**
- Input/output contracts or type field listings — keep those as comments in the types file where they stay in sync
- Function-by-function listings or file path inventories — readers can navigate the code
- Configuration values (batch sizes, env var names) — these drift and the code is authoritative
- Step-by-step narration of what code does — that's what the code is for
- Anything already in CLAUDE.md or CONTRIBUTING.md

Rule of thumb: if you could derive it in 30 seconds by reading the source, it doesn't belong in the doc.

## Task steps

A task declares its steps once, with `defineTask` (`src/tasks/defineTask.ts`). The admin page shows the current step, and the duration of each step is recorded with the run. A task that declares no steps does not pass the typecheck.

Put all slow work inside a step, and split where the time or the cause of a failure differs. How to choose, name and count steps, with an example: [the task-creation instructions](./.claude/skills/task-creation/SKILL.md#2-create-task-file-in-srctasks).

## Code Style

- TypeScript strict mode, ESM (`"type": "module"` in `package.json`)
- `.js` extensions in all imports
- No implicit `any` (configured in `tsconfig.json`)
