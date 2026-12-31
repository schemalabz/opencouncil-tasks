# Logs

The server's logs, the logs of PGSync and Redis, and the runs of the [scheduled jobs](scheduled-jobs.md) go to PostHog Logs. The `logs` service in `docker-compose.yml` ships them. It is an OpenTelemetry Collector (`docker/otelcol/config.yaml`).

```mermaid
flowchart LR
    app["app: console calls"] -->|"JSON line per call (LOG_FORMAT=json)"| stdout
    stdout --> docker["Docker json-file log"]
    stdout --> applog["logs/app.log (text)"]
    pgsync & redis --> docker
    docker --> collector["logs service: parse, cut to 16 KB"]
    jobs["job-logs/jobs.log (cron on the host)"] --> collector
    collector -->|OTLP| posthog["PostHog Logs"]
```

## Records

With `LOG_FORMAT=json`, the server writes one JSON line per console call (`src/lib/structuredConsole.ts`). The ~900 console calls stay as they are. A stack trace stays in the record of its call.

Every line of a task carries `trace_id`, `task.type`, `task.id` and `meeting`, from the moment the server accepts the task to its last callback. This includes the lines of a task that waits in the queue, and of a task that is cancelled in the queue. `meeting` is there when the callback URL names a meeting. A line inside a phase also carries `span_id`. The `trace_id` is the run's trace id, the same id that the archive, Langfuse and PostHog's LLM analytics use, so a log line leads to the LLM calls of its run.

`logs/app.log` keeps a text copy: each JSON record becomes `LEVEL [trace] message`. The `/logs` skill reads that file. With `LOG_FORMAT=json`, `docker compose logs app` shows the JSON lines.

Without `LOG_FORMAT=json` (the CLI, local development, a host that does not ship logs), the console prints plain text.

## Services and environments

All services of all environments go to one PostHog project per environment: production to the production project, staging to the staging project, as the opencouncil app does. PostHog filters on two attributes:

| Compose service | `service.name` |
|---|---|
| `app` | `opencouncil-tasks` |
| `pgsync` | `pgsync` |
| `redis` | `redis` |
| none: cron on the host | `opencouncil-jobs` |

`deployment.environment.name` comes from `DEPLOYMENT_ENV`. `/health` reports the same value.

The opencouncil app's [infrastructure document](https://github.com/schemalabz/opencouncil/blob/main/docs/infrastructure.md#logs) (Logs) lists every service that sends logs to these projects. Each `service.name` of the table above needs its row there.

Production and staging run on one host and both write to Docker's log directory. Each service labels its lines with its Compose project, and each project's collector keeps only its own lines.

## Turning it on

The service is off unless the environment's `.env` sets these values:

```
COMPOSE_PROFILES=logs
LOG_FORMAT=json
DEPLOYMENT_ENV=production            # or staging
POSTHOG_PROJECT_TOKEN=phc_...        # the project token of that environment's PostHog project
```

`POSTHOG_PROJECT_TOKEN` is the token that the LLM events use too, so the logs and the LLM events of a run are in one project. The collector also reads `COMPOSE_PROJECT_NAME`, which Compose sets from the directory name unless the `.env` sets it. It keeps only the lines of that project.

Without `LOG_FORMAT=json`, the app's lines ship as plain text: each line of a stack trace becomes its own record, and no record has a trace id. Without `DEPLOYMENT_ENV` the collector stops at start with exit code 1, and `restart: unless-stopped` starts it again in a loop. With a wrong token, PostHog refuses every batch, and only the collector's own output says so. After you start it, read that output once: `docker compose logs logs --tail 20`.

Before the first start, measure how much PGSync writes (`docker compose logs pgsync --since 1m | wc -l`). Its status lines ship too, and PostHog bills by volume.

Start the service with `docker compose up -d logs`. The collector starts at the end of each log file, so it does not ship the history already on the host. It keeps its file positions and its send queue in the Docker volume `otelcol` of the Compose project, named `<project>_otelcol` (`docker volume ls`), so production and staging keep separate state. The volume stays through a restart, a recreate of `logs` and a reboot of the host. `docker compose down -v` removes it, and the next start is then a first start. At this first start, when `app` starts in the same `up`, the first lines of the app can be lost (see Limits). Read them in `logs/app.log` or with `docker compose logs app`.

The collector keeps a line only when it carries the Compose labels, and a container gets them when it is created. The app gets them at its next deploy. PGSync and Redis get them when they are next recreated: do that with PGSync's procedure (`/es-deploy` in the opencouncil repository). A bare `docker compose up -d` recreates both out of that order. Until then, their lines stay on the host only.

A change to `docker/otelcol/config.yaml` or to the `logs` service reaches the collector only with `docker compose up -d --force-recreate logs`. The app's deploy does not recreate it.

Check that the records arrive: on PostHog's Logs page, filter on the service name.

## Secrets and personal data

The collector masks nothing. Every line that a container prints goes to PostHog as it is. This is the policy of the opencouncil app too:

1. The code keeps secrets and personal data out of its lines. Log a URL through `loggableUrl` (`src/tasks/utils/mediaSource.ts`) and a callback URL through `redactCallbackToken` (`src/lib/telemetry/redact.ts`). Log an error's message, not an object that holds a request.
2. PostHog can find what the code missed, after ingestion, with its scrubbing and with an alert on personal data in logs. Each environment's project needs both.

A line that must keep a secret goes to `app.log` in `LOG_DIR` (`logs/app.log` by default) only, through `writeToHostLog` (`src/lib/logPersistence.ts`). Stdout and stderr do not get it, so it stays on the host. The one such line is the last-resort copy of a lost callback in `src/lib/callbackDelivery.ts`: it holds the callback token and can hold a voiceprint, for recovery by hand.

The copy goes to the open stream of `app.log`. When that stream is closed, for example after a write error, or rejects the write, the copy goes to the same file with a synchronous append. When the append fails too, the copy is lost, and the console line says `The result is lost`. This occurs when the folder of `LOG_DIR` cannot be written, as on the previews, and when the disk is full. In no case does the copy go to stdout or stderr.

We do not write the code of PGSync and Redis. If one of them prints a secret, for example a connection URL with its password, the line ships.

The collector reads the whole of Docker's container directory, as root, so it can read the configuration of every container on the host, other projects' included. It reads only the log files. It runs without Linux capabilities and with a read-only root file system, and it writes only to its volume `otelcol`.

## Limits

- Delivery is at least once in normal operation, not exactly once. The collector holds up to 5 seconds of records in memory, and its exporter stops retrying a batch after about 5 minutes of PostHog failures.
- In a burst of lines, the memory limiter of the collector can refuse a batch. The receiver then stops reading the log files and sends the batch again, so the lines of every service ship later. After 5 minutes of refusals it drops the batch and logs `Max elapsed time expired. Dropping data.` A stop or a recreate of the collector while it waits also loses that batch.
- When a log file rotates (at 10 MB), the collector reads the old file to its end. It loses lines only when a file rotates while the collector does not run, or when a file rotates twice between two reads of the log directory. The collector reads the directory every 200 ms, but not while the receiver waits for a refused batch.
- At the first start of the service, when its volume `otelcol` holds no file positions yet, the collector reads each log file from its end. When `app` starts in the same `up`, the first lines of the app can be lost: the collector reads the log file of the app from its end when the file exists before the collector first reads the log directory. A crash at start is in those lines. In three runtime checks, a first start lost the app's first 2 seconds, 1 line of 10, and no line. After the first start, the collector keeps its file positions in that volume, and it reads a log file that is new to it from its start. So a reboot of the host, a deploy of `app` alone, and an `up` that recreates `app` and `logs` together do not lose lines: in a check, a recreate of both lost no line in 3 of 3 runs.
- A record body over 16 KB is cut: PostHog rejects a request over 2 MB, and a batch holds 50 records. The cut keeps whole characters.
- Docker splits a line over 16 KB into parts. The collector joins the parts again, up to 1 MiB.
- A Node crash prints its stack to stderr outside the logger. Each line of that stack becomes its own record.
- With `LOG_FORMAT=json`, `docker compose logs app` shows JSON lines. To read text, use `logs/app.log` (the `/logs` skill).
