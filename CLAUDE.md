# CLAUDE.md

Refer to [CONTRIBUTING.md](./CONTRIBUTING.md) for development setup, testing conventions, project structure, and commit guidelines. That file is the source of truth for both humans and AI agents.

## Project

opencouncil-tasks — TypeScript service that orchestrates media processing pipelines: YouTube download, audio extraction (ffmpeg), speaker diarization (Pyannote), transcription (ElevenLabs Scribe), and video hosting (Mux). Express server with a CLI interface.

## Development Environment

This project uses [Nix](https://nixos.org/) to manage development dependencies. All shell commands (`npm`, `npx`, `node`, etc.) must be run inside the Nix development shell.

**Prefix all commands with `nix develop --command`**, for example:
```bash
nix develop --command npm run typecheck
nix develop --command npm test
```

If you open an interactive shell session first (`nix develop`), subsequent commands in that session don't need the prefix.

## Quick reference

```bash
nix develop                           # enter dev shell (node, npm, weed, ngrok)
npm install                           # install dependencies
npm run typecheck                     # tsc --noEmit (catches errors vitest misses)
npm test                              # unit tests (vitest)
./scripts/smoke.sh                    # end-to-end smoke test (needs ngrok auth + .env)
```

**Before committing, always run:** `npm run typecheck && npm test`

## Debugging and evaluating LLM calls

Every task run is archived with every call's verbatim request and response (`ARCHIVE_URL`), and also traced to Langfuse and PostHog when configured — see [docs/evals.md](./docs/evals.md) and [docs/observability.md](./docs/observability.md). Debug LLM behavior from the run, not from logs. The `runs` commands read the archive. Access and setup (a key, `.env`, `eval archive selftest`): [docs/evals.md#access-and-setup](./docs/evals.md#access-and-setup).

```bash
npm run cli -- runs list --task summarize --meeting <cityId/meetingId>  # find runs
npm run cli -- runs show <traceId>                                      # phase/call tree with usage & cost
npm run cli -- runs call <traceId> '#1' -p request -x                   # one call, prompts inlined
npm run cli -- runs compare --meeting <cityId/meetingId>                # diff two summarize runs
npm run cli -- eval task run <task> --request req.json --cassette <traceId>  # replay a run offline
```

Use `eval run` / `eval compare` / `eval gate` when the cases cover the changed behavior.
Check the cases' languages, truth tiers, and recording compatibility before interpreting results.
If coverage is missing or recordings are stale, compare affected archived calls before and after the change.
Report the evidence and the coverage gap. Drafted expectations do not establish output quality.

Keep production fixes separate from new detectors or evaluation infrastructure unless the fix requires them.
Synthetic detector cases protect known behavior. They do not establish production accuracy.
Before promoting a detector, measure false alerts and missed defects on representative labelled outputs.
Reassess detector design and PR scope when repeated bot comments expose the same design limitation.

## Code conventions

- TypeScript strict mode, ESM (`"type": "module"`)
- **Always use `.js` extensions in imports** (ESM requirement, even for .ts files)
- Colocated tests: `foo.ts` → `foo.test.ts`
- Conventional commits: `feat:`, `fix:`, `refactor:`, `test:`, `chore:`, `docs:`
- **Do NOT add `Co-Authored-By` lines to commits**

## Architecture

- **`src/tasks/*.ts`** — Each file exports a task made with `defineTask(steps, run)`: see [Task steps](./CONTRIBUTING.md#task-steps)
- **`src/tasks/pipeline.ts`** — Orchestrates tasks via `createPipeline(deps)` factory (dependency injection)
- **`src/tasks/utils/`** — Pure helper functions (parsing, formatting, filters)
- **`src/lib/`** — Service clients (ElevenLabs Scribe, Pyannote, Mux, S3, callback server)
- **`src/types.ts`** — Shared type definitions
- **`src/server.ts`** — Express API server
- **`src/cli.ts`** — CLI interface (pipeline, individual tasks, smoke test)

## Key types

- `DefinedTask<Args, Ret>` — a task with its declared steps, the only kind the registry accepts — defined in `src/tasks/defineTask.ts`
- `PipelineDeps` — all injectable dependencies for the pipeline — defined in `src/tasks/pipeline.ts`
- `TranscribeRequest` / `TranscribeResult` — pipeline input/output — defined in `src/types.ts`

## Task versioning

Tasks in `src/tasks/registry.ts` (`TASKS`, which `src/server.ts` and the eval task runner both read) have a `version` field in their metadata. This version is sent with callbacks and stored on `TaskStatus` in the opencouncil database. Bump when consumers need to know results are different.

## External services

- **Pyannote** — speaker diarization (async, posts result to callback URL)
- **ElevenLabs Scribe** — speech-to-text transcription (synchronous API, ~12s per audio-minute)
- **Mux** — video hosting and playback
- **S3-compatible storage** — DigitalOcean Spaces (production) or SeaweedFS (development, PR previews)

The callback server (`src/lib/CallbackServer.ts`) receives async results from Pyannote. It requires `PUBLIC_URL` to be set to a publicly reachable address (e.g. via ngrok for local dev).

## Deployment

Both environments run via Docker Compose on `134.122.74.255`:

| Environment | Directory | Container | Logs |
|---|---|---|---|
| **Production** | `/root/opencouncil-tasks/` | `opencouncil-tasks-app-1` | `/root/opencouncil-tasks/logs/app.log` |
| **Staging** | `/root/staging-opencouncil-tasks/` | `staging-opencouncil-tasks-app-1` | `/root/staging-opencouncil-tasks/logs/app.log` |

A merge to `main` deploys to staging. `/release` moves the `production` branch, which deploys to production. See [docs/deployment.md](./docs/deployment.md).

Access via `ssh root@134.122.74.255`. Use the `/logs` skill for quick log access from your local machine. When an environment turns on the `logs` service, its logs, PGSync's and Redis's go to PostHog Logs too: see [docs/logs.md](./docs/logs.md).

## Preview deployments

Every PR against `main` auto-deploys a preview at `https://pr-<N>.tasks.opencouncil.dev` (the old `pr-<N>.tasks.opencouncil.gr` links 301-redirect there).
See [docs/guides/preview-deployments.md](./docs/guides/preview-deployments.md) — includes a "Testing a preview during PR review" section.

## Verifying task endpoints

Task endpoints are **async**: they return immediately, then POST progress + result (with a `version`) to a `callbackUrl`. Request shapes are in `src/types.ts`.

- **Locally**: `./scripts/smoke.sh` runs the full pipeline (needs ngrok auth + `.env`) — the only way to exercise storage/download-heavy tasks.
- **Against a PR preview**: see [Preview deployments](#preview-deployments) above.
