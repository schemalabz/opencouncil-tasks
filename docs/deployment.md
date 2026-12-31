# Deployment

| Branch | Environment | Address | Checkout on the server |
|---|---|---|---|
| `main` | staging | `https://tasks.staging.opencouncil.gr` | `/root/staging-opencouncil-tasks` |
| `production` | production | `https://tasks.opencouncil.gr` | `/root/opencouncil-tasks` |

A push to either branch deploys it, after the checks in `.github/workflows/ci.yml` pass. `main` moves with each merge. `production` moves with `/release` or a hotfix. `/health` reports the running `commit`, and the `environment` from `DEPLOYMENT_ENV` in the `.env`.

## What a deploy does

The `deploy` job sends the commit over SSH to `scripts/deploy.sh` on the server. The script:

1. Accepts only a commit of the branch of that environment. It reads the container of the app: the label of the container says which commit is deployed, and the checkout does not. It skips a commit that the deployed one already contains.
2. Builds the image while the old app still works.
3. Checks for running and queued tasks. Tasks live in memory, so a restart loses them. When there are any, the job tries again every minute: for 30 minutes on staging, for 2 hours on production. Then it fails, and nothing was restarted. Run the job again later.
4. Replaces the `app` container only, and waits until the container runs the new image and `/health` answers.
5. Puts the earlier image back when the new app does not start, and fails the job.
6. On production, installs the [scheduled jobs](./scheduled-jobs.md) of the commit. When it cannot, for example because a person edited them on the server, the job shows a warning and does not fail. Remove the cause and run the job again: for a commit that already runs, the script does only this step.

A task that arrives in the second between the check and the restart can still be lost. Only tasks are protected: an open upload, another open request and a CLI command in the container end with the restart.

The job also tries again when it loses the connection to the server, and fails after 5 lost connections in a row.

## Messages of a failed deploy

The log of the job is public, and a message of Docker Compose or of the app can quote a part of the `.env`. So the job shows only the sentences of the script and the output of the build. All other messages, with the last lines of the log of an app that did not start, are in `deploy.log` in the checkout on the server. Only root can read this file. It keeps about the last 1 MB.

```bash
ssh root@<server> tail -n 100 /root/staging-opencouncil-tasks/deploy.log
```

A run by hand on the server shows all messages in the terminal and does not write to the file.

## Test of the script

`scripts/deploy-test.sh` tests the script on a local Docker with a stub app. CI runs it.

## When the app is down

| State of the app | What a deploy does |
|---|---|
| Stopped, or in a crash loop | It holds no tasks, so the deploy goes on. For the commit that is already deployed, it makes a new container. After you repair the `.env`, run the last `deploy` job again. |
| Runs, but does not answer | It can hold tasks. The script watches it for 30 seconds, and then the job fails with "cannot read the running tasks". Nothing was restarted. |

To deploy in the second state, look at the logs first (`docker compose logs app --tail 100` in the checkout). When the tasks can be lost, run the script on the server with the full SHA:

```bash
/root/opencouncil-tasks/scripts/deploy.sh production <commit> --force
```

A job that fails with "The app runs the image ..., not ..." built an image that Compose does not use. The name of the image comes from the name of the checkout folder, so the `.env` must not set `COMPOSE_PROJECT_NAME` to another name.

## Changes that a deploy does not apply

The deploy does not touch PGSync, Redis or the log collector. The job shows a warning when a commit changes their files:

- `docker/pgsync` or the `pgsync` service: `/es-deploy` in the opencouncil repository, and [pgsync-setup.md](./pgsync-setup.md).
- `docker/otelcol` or the `logs` service: `docker compose up -d --force-recreate logs` in the checkout ([logs.md](./logs.md)). Only when the `.env` there sets `COMPOSE_PROFILES=logs`: the command also starts a collector that is turned off.

New variables go into the `.env` on the server before the merge that needs them. A deploy of a new commit reads the `.env` again; a new run of the same commit does not restart an app that answers. To apply a changed variable with no new commit, look at the running tasks first, because this loses them, and then run in the checkout:

```bash
docker compose up -d --no-build --no-deps app
```

## Hotfix

For a fix that cannot wait for what is on `main`: branch from `production`, and open a pull request against `production`. Its merge deploys to production after CI. It has no tag, so `/health` shows the last version with a suffix.

The next `/release` finds the hotfix, rebases `main` on `production` so that `main` has it too, and names it in the notes. Until then staging does not have the fix.

## Rollback

`/rollback` puts an earlier version back. It runs this on the server, with the full SHA:

```bash
/root/opencouncil-tasks/scripts/deploy.sh production <commit> --allow-older
```

A successful deploy gives the image that it replaced the tag `previous`, and removes the older ones. So going back one version takes seconds, and any other version is built again. `/rollback` takes its default target from that tag; `scripts/deploy.sh --versions` prints it. A deploy that fails or ends as busy does not move the tag. The tag `deployed` is the version of the last successful deploy. When the script dies in the middle, or cannot start the earlier app again, the container has another image, and there is no default target until a deploy succeeds: run the job again. There is also none after a start by hand, after a deploy when the app had no container, and after a try to deploy another commit over an app that does not answer and whose own deploy did not succeed: nobody knows if that version ever worked. The first deploy that succeeds after that only starts the record again. The deploy after it has a default target. The script does not restart while tasks are running: it stops with exit code 75. `--force` restarts anyway and loses them. The next deploy of the branch replaces the rollback.

The script refuses commits from before it existed. For those, in the checkout on the server:

```bash
git checkout <tag> && docker compose up app -d --build
```

This removes the script from the checkout, and the next deploy needs it there. So check out a commit that has the script right after it, for example `git checkout origin/production`. This restarts nothing.

An image that was built by hand has no commit label, so `/rollback` cannot name its version. The first deploy with the script keeps that image too. To go back to it by hand, in the checkout on the server:

```bash
docker tag <directory name>-app:previous <directory name>-app:latest
docker compose up -d --no-build --no-deps app
```

Neither way by hand checks for running tasks: a restart loses them.

## Setup of an environment

Each environment has its own SSH key, and the server lets that key run one command. In `/root/.ssh/authorized_keys`, one line for each:

```
restrict,command="/root/staging-opencouncil-tasks/scripts/deploy.sh main" ssh-ed25519 AAAA... tasks-deploy-staging
restrict,command="/root/opencouncil-tasks/scripts/deploy.sh production" ssh-ed25519 AAAA... tasks-deploy-production
```

The key runs the script of the checkout, so the checkout must hold a commit that has `scripts/deploy.sh`. The `.env` of each checkout sets `DEPLOYMENT_ENV`.

In GitHub, the environments `staging` and `production` each accept deployments from their own branch only, and hold:

| Name | Kind | Value |
|---|---|---|
| `DEPLOY_SSH_KEY` | secret | The private key of this environment |
| `DEPLOY_HOST` | variable | `root@<server>` |
| `DEPLOY_KNOWN_HOSTS` | variable | The host key line of the server, from `ssh-keyscan -t ed25519 <server>`, compared with `/etc/ssh/ssh_host_ed25519_key.pub` on the server |
| `DEPLOY_URL` | variable | The address in the first table |

To move an environment to another server, prepare a checkout there and change `DEPLOY_HOST` and `DEPLOY_KNOWN_HOSTS`.
