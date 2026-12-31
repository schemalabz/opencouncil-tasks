---
name: rollback
description: Put an earlier version of the tasks server back on production or staging, over SSH, without a new build when the previous image is still there.
disable-model-invocation: true
argument-hint: "[production|staging] [<tag or commit>]"
---

# Rollback

Put an earlier commit back on one environment. The branch does not move, so this buys time for a fix. [docs/deployment.md](../../../docs/deployment.md) describes the deploys.

## Arguments

- Environment: `production` (default) or `staging`.
- Target: a release tag or a commit. Default: the version that the last deploy replaced.

| Environment | Branch | Directory on `root@134.122.74.255` | Address |
|---|---|---|---|
| production | `production` | `/root/opencouncil-tasks` | `https://tasks.opencouncil.gr` |
| staging | `main` | `/root/staging-opencouncil-tasks` | `https://tasks.staging.opencouncil.gr` |

## Step 1: Find the running commit and the target

```bash
NAMED="<tag or commit>"   # empty when the user named no target
git remote | grep -q upstream && REMOTE=upstream || REMOTE=origin
git fetch $REMOTE --tags
stop() { echo "STOP: $*"; exit 1; }
server() { VERSIONS=$(ssh root@134.122.74.255 '<directory>/scripts/deploy.sh --versions') && printf '%s\n' "$VERSIONS" | sed -n "s/^$1=//p"; }
commit_of() { [ -n "$1" ] && git rev-parse --verify --quiet "$1^{commit}"; }

# An image that was built by hand has a version and no commit
if HEALTH=$(curl -sf --max-time 10 <address>/health); then
  RUNNING=$(printf '%s' "$HEALTH" | python3 -c 'import json,sys; h=json.load(sys.stdin); print(h.get("commit") or h.get("version") or "")')
else
  RUNNING=$(server running) || stop "/health and the server do not answer"
fi
RUNNING=$(commit_of "$RUNNING") || stop "the running commit is not known"

if [ -n "$NAMED" ]; then
  TARGET=$(commit_of "$NAMED") || stop "$NAMED is not a tag or a commit"
else
  TARGET=$(server previous) || stop "cannot read the versions on the server"
  [ -n "$TARGET" ] || stop "the server has no earlier version on record"
  [ "$TARGET" != unknown ] || stop "the version of the earlier image is not known, and the script refuses it"
  TARGET=$(commit_of "$TARGET") || stop "the earlier version is not in this repository"
fi
[ "$TARGET" != "$RUNNING" ] || stop "the target already runs"

echo "Running: $RUNNING ($(git describe --tags --always $RUNNING))"
echo "Target:  $TARGET ($(git describe --tags --always $TARGET))"
git merge-base --is-ancestor $RUNNING $TARGET && echo "The target is newer than the running commit"
true
```

When this prints `STOP`, stop the rollback and tell the user the reason. Do not look for the commit in another place: the checkout on the server and the list of images do not say what ran.

- No running commit: the user must find out what runs before anything changes.
- No earlier version on record: the last deploy may not have ended (look at its job), it may have replaced an app that did not answer, after a deploy that did not succeed, or the app was started by hand. Ask the user for a target. Do not propose "the release before": after a hotfix, that version does not have the hotfix.
- The version of the earlier image is not known: a person built it by hand, without the script. The image is still on the server. [docs/deployment.md](../../../docs/deployment.md#rollback) has the way back to it by hand. Give it to the user, or ask for a target.

When the default target is newer than the running commit, somebody already rolled back: ask the user for a target.

If a deploy of this branch still runs or waits (`gh run list --workflow ci.yml --branch <branch> --limit 3`), tell the user. It would put the new commit back, so cancel it first, with their yes.

## Step 2: Show what the rollback changes

```bash
git log --oneline $TARGET..$RUNNING                                     # what goes away
git diff $TARGET $RUNNING -- src/types.ts src/tasks/registry.ts         # what the opencouncil app may depend on
git diff --stat $TARGET $RUNNING -- .env.example docker docker-compose.yml   # what the rollback does not undo
git diff $TARGET $RUNNING -- ops/crontab                                # production: the scheduled jobs that change back
git cat-file -e $TARGET:ops/crontab 2>/dev/null || echo "The target has no scheduled jobs"
```

Tell the user when the app that runs now sends a field, calls a task, or expects a result that the target does not have. The app may then need a rollback too.

When production goes back to a target with no scheduled jobs, every job on the server stops. Tell the user before the rollback, and give them the steps of [docs/scheduled-jobs.md](../../../docs/scheduled-jobs.md#rollback).

## Step 3: Confirm and roll back

Show the environment, the running version, the target and the points of Step 2. **Wait for a clear yes.** Then:

```bash
ssh root@134.122.74.255 '<directory>/scripts/deploy.sh <branch> <full target SHA> --allow-older'
```

- **0:** done. The script checked `/health` before it ended.
- **75:** tasks are running or another deploy is in progress, and nothing changed. The output says which. For tasks, show the user each one with the command below, and ask: wait and try again, or add `--force`, which loses those tasks. Never add `--force` without that answer.
- **1:** the output says why, and what runs now.

This prints type, stage, age and id of each running and queued task. It changes nothing:

```bash
ssh root@134.122.74.255 'cd <directory> && docker compose exec -T app node -' <<'JS'
const tokens = JSON.parse(process.env.API_TOKENS || require('fs').readFileSync('secrets/apiTokens.json', 'utf8'));
fetch(`http://localhost:${process.env.PORT || 3000}/tasks`, {
    headers: { Authorization: `Bearer ${tokens[0]}` },
    signal: AbortSignal.timeout(10000),
}).then(async (res) => {
    if (!res.ok) throw new Error(`/tasks answered ${res.status}`);
    const { running, queued } = await res.json();
    for (const { taskType, stage = 'queued', createdAt, taskId } of [...running, ...queued]) {
        console.log(`${taskType} | ${stage} | ${Math.round((Date.now() - new Date(createdAt)) / 60000)} min | ${taskId}`);
    }
}).catch((error) => { console.error(error.message); process.exit(1); });
JS
```

If the permission layer blocks the command, do not work around it. Give it to the user to run.

## Step 4: Verify and hand over

Check that `/health` reports the target, then tell the user:

- The next deploy of the branch replaces the rollback, and so does a new run of the last `deploy` job. For production that is the next `/release` or hotfix. For staging it is the next merge to `main`, so revert the bad change there first.
- The way forward: a revert or a fix on `main` and then `/release`, or a hotfix on `production` (`docs/deployment.md`, "Hotfix").
