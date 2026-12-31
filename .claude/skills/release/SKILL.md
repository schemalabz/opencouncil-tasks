---
name: release
description: Merge source branch (default main) to production, create a CalVer release, and generate release content (GitHub release notes, Discord announcement)
disable-model-invocation: true
argument-hint: "[dry-run] [from:<branch>] | <ref>..<ref>"
---

# Release

Merge a source branch into production, tag a CalVer release, and generate release content for multiple channels.

`main` deploys to staging, and `production` deploys to production ([docs/deployment.md](../../../docs/deployment.md)). This skill follows the `/release` of the opencouncil repository. When you change a step that both have, change both.

## Arguments

- `$ARGUMENTS` — optional, space-separated tokens:
  - `dry-run` — generate content without merging, tagging, or publishing
  - `from:<branch>` — override the source branch (default: `main`). Examples: `from:staging`, `from:develop`
  - `<ref>..<ref>` — generate content for an arbitrary git range. Implies dry-run — no merge, tag, or publish. Examples:
    - `abc123..def456` — between two commits
    - `2026.4.1..2026.4.2` — between two tags
    - `2026.4.2..HEAD` — from a tag to current HEAD
  - *(empty)* — full release: main → production merge, tag, GitHub release, content generation

Tokens can appear in any order. `from:<branch>` is ignored when an explicit `<ref>..<ref>` range is given.

## Setup

Runs first in every mode, including dry-run — everything downstream reads `$REMOTE`, and a stale remote-tracking ref would quietly release the wrong commits.

```bash
# Use 'upstream' if it exists, otherwise 'origin' — varies by contributor setup
git remote | grep -q upstream && REMOTE=upstream || REMOTE=origin

# Every gh call needs the repo named explicitly: a contributor has both a fork
# (origin) and the upstream, and gh refuses to guess between them
REPO=$(gh repo view "$(git remote get-url $REMOTE)" --json nameWithOwner -q .nameWithOwner)
echo "Using remote: $REMOTE  ($REPO)"

git fetch $REMOTE --tags
```

Use `$REMOTE` and `$REPO` throughout instead of hardcoding a remote or a repository name, and prefer `$REMOTE/<branch>` over local branch names: in a repo that does its work in worktrees, local `main` and `production` are routinely stale.

## Argument Parsing

Parse `$ARGUMENTS` to determine the mode:

1. Extract `from:<branch>` if present → set `SOURCE_BRANCH` to `<branch>`, otherwise default to `main`.

2. If `$ARGUMENTS` contains `..`, treat it as an **explicit range**. Validate both refs exist:
   ```bash
   git rev-parse --verify <left-ref>
   git rev-parse --verify <right-ref>
   ```
   Set `RANGE="<left-ref>..<right-ref>"`, `EXPLICIT_RANGE=true` and `DRY_RUN=true`.

3. If `$ARGUMENTS` contains `dry-run`, leave `RANGE` unset — Step 2 derives it — and set `DRY_RUN=true`.

4. If `$ARGUMENTS` is empty (or only `from:<branch>`), leave `RANGE` unset — Step 2 derives it — and set `DRY_RUN=false`.

### Two ranges, and why they differ

- **`$RANGE` — what to write about.** Everything never announced: `$LAST_TAG..$REMOTE/$SOURCE_BRANCH`. Derived in Step 2 unless set explicitly here. Use it for every log/diff/content command.
- **`$MERGE_RANGE` — what to deploy.** `$REMOTE/production..$REMOTE/$SOURCE_BRANCH`. Used only by Step 1's "is there anything to deploy?" check; Step 6 pushes a refspec rather than reusing it.

`$LAST_TAG` is the tag of the last **published GitHub release**. The newest tag proves no release here: it goes out before the deploy (Step 6), and the deploy can fail.

The two ranges coincide only when `$LAST_TAG` sits exactly on production's tip. They diverge when someone pushes to production without a release, and when a release fails after its push. Deriving release notes from `$MERGE_RANGE` would then silently omit those commits. Step 2 detects this and says so.

Skip Steps 1 and 6 entirely when `DRY_RUN=true`. Setup above always runs.

## Step 1: Pre-flight Checks

Verify the repo is in a clean state and the branches exist:

```bash
# Ensure working tree is clean
git status --porcelain

# Verify both branches exist
git rev-parse --verify $REMOTE/$SOURCE_BRANCH
git rev-parse --verify $REMOTE/production
```

Check there are actually changes to deploy:

```bash
MERGE_RANGE="$REMOTE/production..$REMOTE/$SOURCE_BRANCH"

# Show what source branch has that production doesn't
git log --oneline $MERGE_RANGE
```

If this is empty, production is already at the source branch's tip. That is **not** automatically "nothing to release" — production may hold commits that no published release has. In both cases, list what was never announced:

```bash
RELEASES=$(gh release list --repo "${REPO:?}" --exclude-drafts --json tagName -q '.[].tagName') || { echo "STOP: cannot read the releases"; exit 1; }
LAST_TAG=$(printf '%s\n' "$RELEASES" | grep '^20[0-9][0-9]\.[0-9]' | sort -V | tail -1)
git log --oneline ${LAST_TAG:+$LAST_TAG..}$REMOTE/$SOURCE_BRANCH
```

The `${LAST_TAG:+…}` guard matters: with no published release yet, a bare `..$REMOTE/$SOURCE_BRANCH` means `HEAD..$REMOTE/$SOURCE_BRANCH`, which answers a different question and would be wrong silently.

If both are empty, stop and tell the user — there's genuinely nothing to release. If only the second has commits, continue: this is a tag-only release (Step 6's fast-forward becomes a no-op, but the tag and GitHub release are still needed).

### Check for manual steps

The deploy restarts only the app. Find what it does not do. Look from the last published release, because the steps of a failed release can still be due:

```bash
RANGE="${LAST_TAG:+$LAST_TAG..}$REMOTE/$SOURCE_BRANCH"
# PGSync, the log collector, or a service definition
git diff --stat $RANGE -- docker/pgsync docker/otelcol docker-compose.yml
# Variables that the server's .env may need
git diff $RANGE -- .env.example
```

Read also the `## Release needs` section of each pull request in the range, with the loop of the "Privacy check" over `$RANGE`. It names a deploy order with the opencouncil app, and manual steps.

Show the user each item with its moment, before or after the release. `docs/deployment.md` says how to apply a change of PGSync or the log collector. A new variable goes into the production `.env` before the push. Stop until the "before" steps are done.

### Privacy check

The privacy policy is in the opencouncil repository (`src/app/[locale]/(other)/privacy/page.tsx`). It must cover new processing of personal data before that processing reaches production. The comment at the top of that file defines new processing. This server sends recordings, transcripts and documents to external services, so look for new processing in the code first, and read the declarations after that.

1. Look in the code:

   ```bash
   # Keys of new external services, and new SDKs
   git diff $MERGE_RANGE -- .env.example package.json
   # New external hosts
   git diff $MERGE_RANGE -- . ':!package-lock.json' ':!*.md' ':!**/*.test.*' ':!evals' ':!fixtures' | grep -E '^\+.*https?://' | grep -v '^+++'
   # Code that builds a request or a prompt, and sinks of logs and traces
   git diff --stat $MERGE_RANGE -- src/lib src/tasks docker/otelcol ':!**/*.test.*'
   ```

   Check two cases that these signals miss: new data to a service that we already use, for example a new field in a prompt, and a new log or trace sink that sends data of code outside the diff. For each item, write down which service receives which data, with the file and line.

2. Read the declarations of the pull requests in the range, and list the commits that belong to no pull request:

   ```bash
   for sha in $(git log --format=%H $MERGE_RANGE); do
     n=$(gh api "repos/$REPO/commits/$sha/pulls" -q '.[0].number' 2>/dev/null)
     if [ -n "$n" ]; then echo "$n"; else echo "no pull request: $(git log -1 --format='%h %s' "$sha")" >&2; fi
   done | sort -un | while read -r n; do
     echo "== #$n"
     gh pr view "$n" --repo "$REPO" --json body -q .body | awk '/^(#+ |<!--)/{p = tolower($0) ~ /^#+ +(privacy|release needs)/} p'
   done
   ```

3. When you found new processing, read the policy that is live, and compare:

   ```bash
   gh api "repos/schemalabz/opencouncil/contents/src/app/%5Blocale%5D/(other)/privacy/page.tsx?ref=production" \
     -H 'Accept: application/vnd.github.raw' | grep -E '"(title|content)"' | sed 's/\\n/\n/g'
   ```

   A retention that a service sets in its own settings is not in the repository. Ask the user for that value.

4. Show the user a table: item, where you found it (code, declaration, or both), service, data, and coverage ("covered" with the section, "partly covered" with what is missing, or "not covered"). When an item is not fully covered, stop the release. The user decides. A policy change lands in the opencouncil repository, and is live, before this release continues.

This check cannot see processing that is configured outside the repository, for example a host or a log destination that comes from the `.env` of the server. Tell the user so with the table.

### Create backup branches

Back up only what a release can actually lose, and clear the previous release's backups first — nothing in this workflow ever reads a backup older than one cycle.

```bash
# Detect hotfixes now: it decides whether production needs a backup, and it must be
# evaluated BEFORE the rebase below, which folds these commits into the source branch
HOTFIXES=$(git log --oneline $REMOTE/$SOURCE_BRANCH..$REMOTE/production)

# Previous releases' backups are dead weight once this release starts
git branch --list 'backup/*-pre-release-*' | tr -d ' ' | xargs -r git branch -D

TIMESTAMP=$(date +%Y%m%d-%H%M%S)

# Source branch: the hotfix rebase below rewrites these commits to new SHAs
git branch backup/$SOURCE_BRANCH-pre-release-$TIMESTAMP $REMOTE/$SOURCE_BRANCH

# Production: only when it carries commits that may exist nowhere else
if [ -n "$HOTFIXES" ]; then
  git branch backup/production-pre-release-$TIMESTAMP $REMOTE/production
fi
```

**Why production is usually skipped:** the release only ever fast-forwards production, so its pre-release tip stays reachable as an ancestor of the new tip — a backup pointer adds nothing. The exception is a hotfix applied directly to production: every other commit in a release arrived via a PR and so has a second home on a PR branch, but a direct hotfix may exist on no other ref anywhere.

Tell the user which backup branches were created. Note that a deleted branch's commits stay recoverable by SHA from the reflog, which git enables by default in any non-bare repo (`core.logAllRefUpdates`); once unreachable they survive `gc.reflogExpireUnreachable`, 30 days by default. These branches exist for discoverability — finding a commit by name instead of digging through `git reflog` — not as the only safety net.

### Check for production-only commits (hotfixes)

Production may have commits that source branch doesn't (e.g., hotfixes applied directly to production) — captured as `$HOTFIXES` above:

```bash
echo "${HOTFIXES:-none}"
```

If this returns any commits, **source branch must be rebased on top of production before proceeding**. Tell the user:
- Show them the production-only commits
- Explain that source branch needs to be rebased onto production to maintain linear history
- **Do not proceed with the release until this is resolved**

The rebase should happen on the source branch before the release continues. Do it in a worktree, not by switching the branch of the main checkout:
```bash
OLD=$(git rev-parse $REMOTE/$SOURCE_BRANCH)
DIR=$(mktemp -d)/rebase && git worktree add --detach "$DIR" $OLD
git -C "$DIR" rebase --rebase-merges $REMOTE/production
NEW=$(git -C "$DIR" rev-parse HEAD)

# The rebase makes merge commits again, and can lose a conflict that one of them resolved.
# The result must be the code that a merge gives: this must print nothing.
git diff --stat $(git merge-tree --write-tree $OLD $REMOTE/production) $NEW
```

If the rebase or `merge-tree` stops on a conflict, or the diff is not empty, show the user and agree on the result first. Then list the open pull requests (`gh pr list --repo $REPO --base $SOURCE_BRANCH`), because their branches need a rebase too, and push:
```bash
git push $REMOTE ${NEW:?}:refs/heads/$SOURCE_BRANCH --force-with-lease=$SOURCE_BRANCH:${OLD:?}
git worktree remove "$DIR"
```
**Always confirm with the user before force-pushing.** After the rebase, re-run the pre-flight checks. No build has checked the rebased tip, so Step 6 waits for staging before production gets it.

## Step 2: Gather Context

Determine the last published release. It defines `$RANGE` — **unless** Argument Parsing already set one from an explicit `<ref>..<ref>`, which must win:

```bash
# Content range: everything never announced. The ${LAST_TAG:+…} guard falls
# back to the full history on a repo with no published release yet; a bare '..ref' would
# silently mean 'HEAD..ref'.
if [ -z "$EXPLICIT_RANGE" ]; then
  RELEASES=$(gh release list --repo "${REPO:?}" --exclude-drafts --json tagName -q '.[].tagName') || { echo "STOP: cannot read the releases"; exit 1; }
  LAST_TAG=$(printf '%s\n' "$RELEASES" | grep '^20[0-9][0-9]\.[0-9]' | sort -V | tail -1)
  echo "Last release: ${LAST_TAG:-none}"
  RANGE="${LAST_TAG:+$LAST_TAG..}$REMOTE/$SOURCE_BRANCH"
fi
echo "Content range: $RANGE"
```

### Check for unannounced production commits

Skip this when `$EXPLICIT_RANGE` is set — the user named the span deliberately.

```bash
# Commits already on production that no published release has
git log --oneline --decorate ${LAST_TAG:+$LAST_TAG..}$REMOTE/production
```

If this is non-empty, there are two causes. A release tag on one of the commits means that this release did not finish: usually its deploy failed, and its commits were never live. Without a tag, someone pushed to production outside this workflow. **Tell the user explicitly** — which commits, which cause, and that the release notes therefore cover more than the pending merge does. This is expected to happen from time to time; it is not an error and does not block the release. `$RANGE` already accounts for it, so no adjustment is needed — but the user should know the notes may announce work that has been live for a while, since that can affect how the Discord message is worded.

Collect the commit log for the range:

```bash
git log --format="%H %s" $RANGE
```

Collect the raw material:

```bash
# Diff stat for scope overview
git diff --stat $RANGE

# Changed files
git diff --name-only $RANGE
```

Read the full diff for understanding the substance of changes:

```bash
git diff $RANGE
```

**Important**: Commit messages are a signal, not the source of truth. Always cross-reference messages against the actual diff to understand what really changed. Commits may understate, overstate, or mislabel changes.

### Task version check

The app stores the `version` of a task with each result. For each versioned task in `src/tasks/registry.ts`, answer two questions from evidence, not inference:

- **Why did each bump happen?** Find the commit that changed the `version:` line and use its stated reason. The reason is often not the main change of the release.
  ```bash
  git log $RANGE -L <start>,<end>:src/tasks/registry.ts
  ```
- **Should a bump have happened, but did not?** Decide whether results differ for existing callers. A type change alone is no proof: a field that TypeScript requires, but that the route does not validate and that has a default, is backward compatible. New behavior behind a value that no caller sends changes no result.

Tell the user about a missing bump. When `DRY_RUN=false`, stop before you write the notes: the fix lands through a pull request, and the release starts again from Setup.

### Collect contributors

GitHub builds the release page's "Contributors" list from the users @-mentioned in the body — not from the commits. Credit everyone who authored code in the range.

**Never read contributors from PR numbers in commit subjects.** Only a squash merge writes `(#N)` into the subject. A rebase merge writes nothing, so a rebase-merged PR's author reads like a direct push and disappears. Ask GitHub instead, which resolves a login per commit whatever the merge method was:

```bash
HEAD_SHA=$(git rev-parse "${RANGE##*..}^{commit}")            # peel: compare 404s on a tag object
case "$RANGE" in
  *..*) BASE=$(git rev-parse "${RANGE%%..*}^{commit}") ;;
  *)    BASE=$(git rev-list --max-parents=0 "$HEAD_SHA" | tail -1) ;;   # bare ref: no tag yet
esac

gh api "repos/$REPO/compare/$BASE...$HEAD_SHA" --paginate \
  -q '.commits[] | "\(.author.login // .commit.author.email)/\(.author.type // "-")  <- \(.committer.login // .commit.committer.email)/\(.committer.type // "-")"' \
  | sort | uniq -c | sort -rn
```

**Assert the count first:** the first column must sum to `git rev-list --count $RANGE` — one less on a bare ref, where the compare excludes the root commit. Without `--paginate` the API returns 250 commits of any longer range, and any `gh` failure pipes through as a clean empty list — both look like a valid answer.

Then take each row in this order — the never-mention check comes first, because a bot can sit in either slot:

1. **Never @mention a bot:** `/Bot` in the type field, plus `claude` and `web-flow` (a merge made in the web UI), which both report `/User`.
2. **Bot author, human committer → credit the committer.** An agent-written commit that a person pushed carries `claude` as the author.
3. **A never-mention identity on both sides credits nobody** — rule 1 decides that, so `claude <- claude` counts even though both report `/User`. Normal for an agent's direct push and for a Dependabot merge; do not ask the user about it. Confirm the work is not invisible instead — rule 5's command does not select these rows, they have a login. Run `gh api "repos/$REPO/commits/<sha>/pulls"` on the group's commits, which names the pull request author, who belongs in the list when no other row already credits them.
4. **Otherwise credit the author**, a bot in the committer slot included. A differing committer usually only rebased or merged.
5. **A bare email is unresolved** — that commit email is on no account. Ask the pull request it came from, once per distinct email:

   ```bash
   gh api "repos/$REPO/compare/$BASE...$HEAD_SHA" --paginate \
     -q '.commits[] | select(.author.login == null) | "\(.commit.author.email)\t\(.sha)"' \
     | sort -u -k1,1 | while IFS=$'\t' read -r email sha; do
         printf '%s -> ' "$email"; gh api "repos/$REPO/commits/$sha/pulls" -q '.[0].user.login // "no PR"'
       done
   ```

Ask the user only when a person is still unresolved after all five. Never guess a username from a display name.

## Step 3: Determine Version

CalVer format: `YYYY.MM.N` where N is a sequential counter starting at 1, resetting each month.

```bash
YEAR=$(date +%Y)
MONTH=$(date +%-m)
PREFIX="${YEAR}.${MONTH}"

# Find the highest N for this month
LAST_N=$(git tag --list "${PREFIX}.*" --sort=-version:refname | head -1 | awk -F. '{print $3}')

if [ -z "$LAST_N" ]; then
  NEXT_VERSION="${PREFIX}.1"
else
  NEXT_VERSION="${PREFIX}.$((LAST_N + 1))"
fi

echo "Next version: $NEXT_VERSION"
```

The number of a failed release is used. One exception: when `git tag --points-at $REMOTE/$SOURCE_BRANCH` prints a release tag that has no GitHub release, that release did not finish and nothing was added to it. Keep its version as `NEXT_VERSION`, and skip the tag and the push in Step 6.2.

## Step 4: Analyze Changes

Before generating any output, analyze the changes and categorize them:

1. **User-facing features** — new functionality visible to end users
2. **Bug fixes** — things that were broken and are now fixed
3. **Improvements** — enhancements to existing features (UI polish, performance, UX)
4. **Infrastructure/internal** — refactors, dependency updates, CI changes, developer tooling
5. **Task versions** — each bump, old → new, with the reason from Step 2

Prioritize by impact to users and to the people who run the server. Minor internal refactors may not deserve mention in the Discord announcement but belong in the GitHub release notes.

## Step 5: Generate Outputs

Generate two markdown outputs, each following its template. Read each template before generating:

1. **GitHub Release notes** — see [templates/github-release.md](templates/github-release.md)
2. **Discord announcement** — see [templates/discord.md](templates/discord.md)

Present both outputs to the user for review before proceeding.

## Step 6: Merge and Release

**Skip this step if `$ARGUMENTS` contains `dry-run`.**

After the user approves the outputs, set `RELEASE_SHA=$(git rev-parse $REMOTE/$SOURCE_BRANCH)`. Every step below uses this commit, because the source branch can move while a step waits.

1. **Wait for staging.** Staging deploys `main`. Continue when `https://tasks.staging.opencouncil.gr/health` reports `$RELEASE_SHA` in `commit`. A commit that is already live there passes at once. If staging does not reach it, stop and find out why (`gh run list --repo $REPO --workflow ci.yml --branch main`): production gets only a commit that ran on staging. Ask the user whether the release was tested there, and name the "QA after merge" comments of its pull requests that have no answer.

2. **Tag the release and fast-forward production**, in one push and without switching branches. First compare `git rev-parse $REMOTE/production` with `$RELEASE_SHA`: when they are equal, this is a tag-only release, and the push moves only the tag and starts no deploy.
   ```bash
   git tag -a ${NEXT_VERSION:?} ${RELEASE_SHA:?} -m "Release $NEXT_VERSION"
   git push --atomic $REMOTE refs/tags/${NEXT_VERSION:?} ${RELEASE_SHA:?}:refs/heads/production
   ```
   The `:?` stay: with an empty `RELEASE_SHA`, this push deletes `production`.

   The opencouncil app gets its tag after the deploy. Here the tag goes with the branch, because the build takes the `version` of `/health` from it. `--atomic` pushes both or neither.

   If it is rejected as non-fast-forward, **stop**. Production has diverged from the source branch — the hotfix rebase in Step 1 was not completed. Do not add `--force`. Delete the local tag (`git tag -d $NEXT_VERSION`).

3. **Wait for production.** Continue when `https://tasks.opencouncil.gr/health` reports `$RELEASE_SHA` and `$NEXT_VERSION`. CI runs first, and the deploy then waits up to 2 hours for running tasks, so watch the run in the background: `gh run watch <run-id> --repo $REPO --exit-status`.
   - **A tag-only release** has no run to wait for. Check only that `/health` reports `$RELEASE_SHA`, and go on. Tell the user that `version` keeps its suffix until the next deploy. If `/health` reports another commit, the last deploy of `production` failed or was rolled back: find its run, and use the points below.
   - **The server is busy**, and the job waits or gave up. Show the user the type, stage, age and id of each task, with the command in Step 3 of [/rollback](../rollback/SKILL.md). The job log has only the count and the types, because it is public. The user chooses:
     - Wait. When the job gave up, run it again: `gh run rerun <run-id> --repo $REPO --failed`. The tag stays right.
     - Deploy now and lose these tasks: `ssh root@134.122.74.255 '/root/opencouncil-tasks/scripts/deploy.sh production <full RELEASE_SHA> --force'`. Never use `--force` without that answer.
   - **It failed for another reason.** Create no GitHub release yet. Read what runs now and the cause in the job log (`gh run view <run-id> --repo $REPO --log-failed`), and the messages in `deploy.log` on the server ([docs/deployment.md](../../../docs/deployment.md#messages-of-a-failed-deploy)).
     - A cause on the server, for example a wrong `.env` or a full disk: the user repairs it. Run the job again as above, and go on with the same version.
     - A bad commit: stop. The fix gets the next version number, and its notes also cover this release.

4. **Create the GitHub release** using the approved release notes:
   ```bash
   gh release create $NEXT_VERSION --repo $REPO --verify-tag \
     --title "$NEXT_VERSION" --notes-file <release-notes-file>
   ```
   `$REPO` comes from Setup. Pass `--repo` explicitly: without it `gh` fails with `No default remote repository has been set`.

5. Print the Discord announcement markdown for the user to copy, and the manual steps that are due after the release.

If the release breaks something, `/rollback` puts the earlier version back.

**Always confirm with the user before pushing and creating the GitHub release.** These are public-facing, non-reversible actions.

**If a push or release command is blocked by the permission layer**, do not look for a way around it. Report exactly what is done so far and hand the user the remaining commands to run themselves, then verify the outcome:
```bash
git fetch $REMOTE --tags && git log --oneline -1 $REMOTE/production
gh release view $NEXT_VERSION --repo $REPO --json tagName,isDraft,url
```

## Notes

- Stop only when the source branch has nothing past the **last published release** — that, not "nothing past production", is what makes a release empty.
- If the commit history is messy (many fixups, WIP commits), focus on the diff rather than the messages to understand what actually changed.
- **Linear history is enforced**: source branch and production must always share a linear history. Step 6's refspec push guarantees it server-side (git rejects non-fast-forwards by default), as would `--ff-only` locally. If it is rejected, something is wrong — investigate rather than forcing.
