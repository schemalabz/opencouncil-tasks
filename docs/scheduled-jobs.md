# Scheduled jobs

`ops/crontab` is the schedule of the production host: every job, when it runs, and why a job is off. The host gets the file from the repo, so git shows who changed a job, when and why. One job is not in it: `/root/delete_old_data_files.sh` runs each day at 02:00 UTC from root's crontab, and its script is only on the host.

```mermaid
flowchart LR
    file["ops/crontab"] -->|"scripts/deploy.sh, at the production deploy"| cron["cron on the host"]
    cron --> run["scripts/run-job.sh"]
    run --> job["a call to the opencouncil app, a check, or a cleanup"]
    run -->|"one line for each run"| log["job-logs/jobs.log"] --> posthog["PostHog Logs"]
    run -->|"when a job starts to fail, and when it works again"| discord["Discord"]
```

## Change the schedule

- **Add a job of the opencouncil app** (a route `/api/cron/<job>`): in `ops/crontab`, copy the line of `poll-decisions` and change the time and both names. `run-job.sh` gives the job its log line and its alert, and `call-cron.sh` calls the route.
- **Add a different job**: put its script in `scripts/`, and add one line that runs it through `scripts/run-job.sh <name>`. The options are at the top of that script.
- **Switch a job off**: turn its line into a comment. Write the date and the reason above it. **Switch it on**: remove the `#`.

A change reaches the host with the next `/release`: `scripts/deploy.sh` runs `scripts/install-jobs.sh` after the app started. The times are UTC.

**In an emergency**, edit `/etc/cron.d/opencouncil-tasks` on the host. cron takes the edit within a minute. The next deploy installs no jobs and shows a warning on the job in GitHub. Put the edit into `ops/crontab`, or drop it: run `scripts/install-jobs.sh --replace` in `/root/opencouncil-tasks`. `--check` shows the difference and changes nothing.

The install knows an edit by the copy of the last install in `/var/lib/opencouncil-tasks`. Without that copy, a file on the host that differs from the repo counts as an edit. When a write fails, the script ends with 74 and the deploy shows the same warning. Remove the cause, and run `scripts/install-jobs.sh` again.

Production and staging share the host. Only production has jobs, and the install refuses to run from a different folder.

## Rollback

A rollback with `scripts/deploy.sh` also installs the jobs of the earlier commit. A commit from before `ops/crontab` has none, and it does not have the scripts that the jobs need: every job stops, with no alert. The deploy shows a warning. Then, on the host:

1. Remove `/etc/cron.d/opencouncil-tasks`, `/etc/logrotate.d/opencouncil-tasks` and `/var/lib/opencouncil-tasks`.
2. Put the entries of that release into root's crontab. `docs/pgsync-setup.md` of that release has the two checks, and the headers of `scripts/poll-decisions-cron.sh` and `scripts/poll-livestreams-cron.sh` have the two polls. On the host, `check-wal.sh` ran every 4 hours (`0 */4 * * *`), not at the time in that guide.
3. Put the weekly cleanup back: `/etc/cron.weekly/docker-prune`, an executable script that runs `docker system prune -af --filter "until=168h"`. No file of that release names it.

The next release that has `ops/crontab` still runs the earlier `deploy.sh`, which installs nothing and shows no warning. Leave the old entries until its `deploy` job is green. Then remove them and `docker-prune`, and run `scripts/install-jobs.sh` in the checkout. The install refuses to run next to them.

A rollback by hand, to a commit from before `scripts/deploy.sh` ([deployment.md](./deployment.md#rollback)), does not need these three steps. The jobs stop only until the checkout is back at `origin/production`: the scripts of the installed schedule are then there again.

## When a job fails

A job fails when its command ends with an error or reaches its time limit. `run-job.sh` sends one alert to `ALERT_WEBHOOK_URL`, and one more when the job works again. It does not repeat the alert in between. When Discord refuses the alert, the next run of the job tries again.

A job also fails when the host does not let its command start: the file system is read-only, or the folder `job-logs/` or the lock cannot be made. The exit code is then 71. When `job-logs/state/` cannot be written, nothing can record that the alert went out, so each run of each job sends one. The line in the job log can be missing too, and an alert that the job works again comes only for a job that failed before.

`check-pgsync.sh` and `check-wal.sh` look for a problem and alert about it by themselves. `run-job.sh` alerts when such a check could not do its work. One case is missing: when Discord refuses an alert of `check-wal.sh`, the run is still `ok`, and the next run 4 hours later sends the alert again.

Nothing watches this host. When it is down, no job runs and no alert comes.

## Read the runs

Each run writes one JSON line to `job-logs/jobs.log`, with the output of the command in the text. The collector ships the lines to PostHog Logs (`docs/logs.md`) as the service `opencouncil-jobs`, with the attributes `job.name`, `job.result`, `job.exit_code` and `job.duration_ms`.

| `job.result` | Meaning |
|---|---|
| `ok` | The command ended without an error. `check-wal.sh` ends so also when it alerted: its text says what it found. |
| `problem` | The check found a problem and alerted by itself. |
| `failed` | The command ended with an error, reached its time limit, or could not start (exit code 71). |
| `skipped` | The previous run was not finished. |

The runs of the last week that did not end well, in PostHog:

```sql
SELECT timestamp, attributes['job.name'] AS job, attributes['job.result'] AS result, body
FROM logs
WHERE service_name = 'opencouncil-jobs' AND timestamp > now() - INTERVAL 7 DAY
  AND attributes['job.result'] != 'ok'
ORDER BY timestamp DESC LIMIT 100
```

On the host: `tail -n 20 job-logs/jobs.log | jq -r '[.time, .msg] | @tsv'`. The host keeps 30 days.

The whole output of a command goes to PostHog, so a command must not print a secret or personal data. `run-job.sh` removes the values of `CRON_SECRET`, `ALERT_WEBHOOK_URL` and `PG_URL`, and the password in any URL.
