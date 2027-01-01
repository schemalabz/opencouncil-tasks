#!/usr/bin/env bash
# Deploys one commit of a branch to the checkout that holds this script, on the
# server. GitHub Actions calls it over SSH: see docs/deployment.md.
#
#   deploy.sh <branch> <commit> [--allow-older] [--force]
#   deploy.sh --versions   changes nothing: see print_versions
#
#   --allow-older  go back to an earlier commit (a rollback)
#   --force        do not check for running tasks: they are lost
#
# The SSH key of GitHub Actions may only run "deploy.sh <branch>". The commit then
# comes from the SSH command, and the flags are not available. Everybody can read the
# output of such a run: see keep_messages_on_server.
#
# The tag "previous" of the app's image is the record of the version that the last
# successful deploy replaced. The label of that image says which commit it is.
# The tag "deployed" is the version of that deploy itself. When the container has
# another image, a deploy did not end, and "previous" is not about the app that runs.
#
# Exit codes: 0 deployed, or nothing to do; 75 busy, try again later; 1 failed.
set -euo pipefail

BUSY=75
LABEL=org.opencontainers.image.revision
# SSH does not pass variables on, so the key of GitHub Actions cannot change these.
HEALTH_TIMEOUT=${DEPLOY_HEALTH_TIMEOUT:-120}
WATCH_SECONDS=${DEPLOY_WATCH_SECONDS:-30}
MIN_FREE_GB=6
MESSAGES_KEEP_BYTES=1000000

# The output of the run, also after keep_messages_on_server.
exec 3>&1 4>&2
messages=''
explained=false

# say <descriptor> <text>. "|| true": a lost SSH connection must not stop a restart
# halfway.
say() {
    echo "$2" >&"$1" || true
    [[ -z $messages ]] || echo "$2" || true
}
log() { say 3 "[deploy] $*"; }
# GitHub Actions shows this line as a warning on the run.
warn() { say 3 "::warning::$*"; }
die() {
    explained=true
    say 4 "[deploy] ERROR: $*"
    [[ -z $messages ]] || say 4 "[deploy] The messages of Docker, git and the app are on the server, in $messages"
    exit 1
}

# A command that ends the script without "die" has its message only in the file.
explain_exit() {
    local code=$?
    [[ $explained == true || $code == 0 || $code == "$BUSY" ]] || die "the script stopped with exit code $code"
}

# The repository is public, and so is the log of a job. A message of Docker Compose
# or of the app can quote a part of the .env. So from here on only log, warn, die and
# the build write to the output of the run, and all the rest goes to a file.
# Not in logs/ or data/: entrypoint.sh gives these to the user of the app.
keep_messages_on_server() {
    local file=$PWD/deploy.log recent
    # mktemp makes a file that only its owner can read.
    recent=$(mktemp "$file.XXXXXX" 2>/dev/null) || die "cannot write $file, so nothing was changed"
    if [[ -e $file ]]; then
        tail -c "$MESSAGES_KEEP_BYTES" "$file" >"$recent" 2>/dev/null || die "cannot write $recent, so nothing was changed"
    fi
    mv -f "$recent" "$file"
    exec >>"$file" 2>&1
    messages=$file
    trap explain_exit EXIT
}

# Names the cause for the output of the run: the message of Compose can quote the .env.
explain_compose() {
    docker compose config --quiet >/dev/null 2>&1 \
        || log "Docker Compose cannot read its configuration: docker-compose.yml or the .env does not parse, or is not there"
}

# The tasks that a restart would lose, as "<count> <types>". Runs inside the
# container, which has the port and the token.
unfinished_tasks() {
    docker compose exec -T app node -e '
        const fs = require("fs");
        const tokens = JSON.parse(process.env.API_TOKENS || fs.readFileSync("secrets/apiTokens.json", "utf8"));
        fetch(`http://localhost:${process.env.PORT || 3000}/tasks`, {
            headers: { Authorization: `Bearer ${tokens[0]}` },
            signal: AbortSignal.timeout(10000),
        }).then(async (res) => {
            if (!res.ok) throw new Error(`/tasks answered ${res.status}`);
            const { running, queued } = await res.json();
            const tasks = [...running, ...queued];
            console.log(tasks.length, tasks.map((task) => task.taskType).join(", "));
        }).catch((error) => { console.error(error.message); process.exit(1); });
    '
}

healthy() {
    docker exec "$app_id" node -e '
        fetch(`http://localhost:${process.env.PORT || 3000}/health`, { signal: AbortSignal.timeout(5000) })
            .then((res) => process.exit(res.ok ? 0 : 1), () => process.exit(1));
    ' >/dev/null 2>&1
}

# Reads the app's own container into app_*, all empty when there is none. "ps -a"
# also lists the one-off containers of "docker compose run", which are not the app.
inspect_app() {
    local output failed=false ids='' id line oneoff status restarts image image_name commit
    app_id='' app_status='' app_restarts=0 app_image='' app_image_name='' app_commit=''
    # Captured with its messages: Compose fails when it writes one, also a warning, to a
    # lost SSH connection, and a good app would then look like one that is gone.
    output=$(docker compose ps -aq app 2>&1) || failed=true
    while IFS= read -r line; do
        if [[ $line =~ ^[0-9a-f]{12,64}$ ]]; then ids+=" $line"; elif [[ -n $line ]]; then echo "$line" >&2 || true; fi
    done <<<"$output"
    [[ $failed == false ]] || return 1
    for id in $ids; do
        line=$(docker inspect -f "{{index .Config.Labels \"com.docker.compose.oneoff\"}}|{{.State.Status}}|{{.RestartCount}}|{{.Image}}|{{.Config.Image}}|{{index .Config.Labels \"$LABEL\"}}" "$id") || return 1
        IFS='|' read -r oneoff status restarts image image_name commit <<<"$line"
        [[ $oneoff != True ]] || continue
        # An interrupted "up" can leave two: the one that runs has the tasks.
        [[ -z $app_id || $status == running ]] || continue
        app_id=$id app_status=$status app_restarts=$restarts
        app_image=$image app_image_name=$image_name app_commit=$commit
    done
}

# The same, plus app_state:
#   none      there is no container
#   stopped   it does not run
#   healthy   it runs and answers /health
#   crashing  it restarted while the script looked, so it holds no tasks
#   silent    it runs and does not answer: it can hold tasks
read_app() {
    local restarts deadline=$((SECONDS + WATCH_SECONDS))
    inspect_app || return 1
    restarts=$app_restarts
    while true; do
        case $app_status in
            '') app_state=none; return ;;
            restarting) app_state=crashing; return ;;
            running | paused) ;;
            *) app_state=stopped; return ;;
        esac
        # Docker says "running" between two crashes, and an old restart proves nothing.
        if [[ $app_restarts != "$restarts" ]]; then app_state=crashing; return; fi
        if healthy; then app_state=healthy; return; fi
        if ((SECONDS >= deadline)); then app_state=silent; return; fi
        sleep 1
        inspect_app || return 1
    done
}

# start_app <image> [<option of "docker compose up">]: succeeds when the app runs
# this image and answers. Only the app: a deploy must not restart PGSync, Redis or
# the log collector.
start_app() {
    local wanted output deadline id restarts
    wanted=$(docker image inspect -f '{{.Id}}' "$1") || return 1
    # "up" keeps a container that already fits, with the restarts it had before.
    inspect_app || true
    id=$app_id restarts=$app_restarts
    # Captured, because docker stops when it writes to a lost SSH connection.
    if ! output=$(docker compose up -d --no-build --no-deps "${@:2}" app 2>&1); then
        echo "$output" || true
        explain_compose
        log "Docker Compose did not start the app"
        return 1
    fi
    deadline=$((SECONDS + HEALTH_TIMEOUT))
    while true; do
        if inspect_app; then
            if [[ $app_image != "$wanted" ]]; then
                log "The app runs the image ${app_image_name:-none} ($app_image), not $1 ($wanted)"
                return 1
            fi
            [[ $app_id == "$id" ]] || restarts=0
            # A container that restarted has crashed: do not keep the environment down.
            if [[ $app_status != running || $app_restarts -gt $restarts ]]; then
                log "The app stopped or restarted after its start"
                return 1
            fi
            if healthy; then return 0; fi
        fi
        ((SECONDS < deadline)) || { log "The app did not answer /health in $HEALTH_TIMEOUT seconds"; return 1; }
        sleep 2
    done
}

image_commit() { docker image inspect -f "{{index .Config.Labels \"$LABEL\"}}" "$1" 2>/dev/null; }

image_id() { docker image inspect -f '{{.Id}}' "$1" 2>/dev/null; }

# record_deployed <image> <commit>: the container of app_* is a successful deploy of
# this commit, so the version of the last one becomes "previous".
record_deployed() {
    local last recorded
    last=$(image_id "$1:deployed") || last=''
    # A new container for the same commit replaces no version.
    if [[ -z $last || $(image_commit "$1:deployed") != "$2" ]]; then
        recorded=$(image_id "$1:previous") || recorded=''
        if [[ $recorded != "$last" ]]; then
            # First, because an image that loses its last tag to another one stays on the disk.
            # Forced, because a one-off container can still use the image. When the tag stays,
            # "deployed" does not move to this container, so nobody reads it.
            if [[ -n $recorded ]] && ! docker rmi -f "$1:previous" >/dev/null; then
                warn "Cannot remove the record of an older version, so /rollback has no default target."
                return 0
            fi
            # No record is better than the record of an older version: /rollback then asks.
            if [[ -z $last ]]; then
                log "The version before $2 is not known, so there is no version to go back to"
            else
                docker tag "$last" "$1:previous" || warn "Cannot keep the earlier image, so /rollback has no default target."
            fi
        fi
    fi
    docker tag "$app_image" "$1:deployed" || warn "Cannot record this deploy, so /rollback has no default target."
}

# prepare_record <image> <commit>: makes "deployed" the version that a deploy of this
# commit replaces. Before the restart, because the script can die right after it, and
# the container then does not say what it replaced. Reads app_* of read_app.
prepare_record() {
    local last
    last=$(image_id "$1:deployed") || last=''
    [[ $last != "$app_image" ]] || return 0
    # From here on the container is not of the last successful deploy.
    if [[ -n $app_commit ]]; then
        # Its deploy did not end, but it works.
        if [[ $app_state == healthy ]]; then
            record_deployed "$1" "$app_commit"
            [[ $(image_id "$1:deployed") == "$app_image" ]]
            return
        fi
        # Another try of the same commit replaces the version before it.
        if [[ $app_commit == "$2" ]]; then return 0; fi
    fi
    # Started by hand, removed, or down and nobody knows if it ever worked. The image
    # keeps a tag until a deploy succeeds.
    if [[ -n $last ]]; then
        docker tag "$last" "$1:kept" && docker rmi "$1:deployed" >/dev/null || return 1
    fi
    if [[ -n $app_image && -z $app_commit ]]; then docker tag "$app_image" "$1:deployed"; fi
}

# remove_images <image> <commit>: keeps this image and the one of the record, so that a
# rollback needs no build.
remove_images() {
    docker image ls "$1" --format '{{.Tag}}' | while read -r tag; do
        case $tag in
            latest | previous | deployed | "$2" | '<none>') ;;
            *) docker rmi "$1:$tag" >/dev/null || true ;;
        esac
    done
}

# install_jobs <branch> <commit that runs>: the scheduled jobs of the production host
# (docs/scheduled-jobs.md) run from this checkout. Each deploy that ends with its commit
# running calls this, so a new run repairs an install that failed. A failure does not end
# the deploy: the app already runs.
install_jobs() {
    [[ $1 == production ]] || return 0
    local output checkout failed=false
    checkout=$(git rev-parse HEAD) || checkout=unknown
    if [[ $checkout != "$2" ]]; then
        warn "The checkout on the server is at $checkout, and $2 runs, so no scheduled jobs are installed. On the server, run git checkout --detach $2 in the checkout, and run this deploy again."
    elif [[ -e ops/crontab ]]; then
        # Captured, because the script stops when it writes to a lost SSH connection.
        output=$(scripts/install-jobs.sh 2>&1) || failed=true
        echo "$output" || true
        [[ $failed == false ]] || warn "The scheduled jobs of this commit are not installed. On the server, run scripts/install-jobs.sh --check in the checkout. See docs/scheduled-jobs.md."
    elif [[ -e ${HOST_ROOT:-}/etc/cron.d/opencouncil-tasks ]]; then
        warn "This commit has no scheduled jobs, so the jobs on the server have lost their scripts. See docs/scheduled-jobs.md, 'Rollback'."
    fi
}

# For /rollback. Prints the commits of the container of the app and of the version
# that it replaced, as "running=" and "previous=". Empty: not there, or not known.
# "previous" is "unknown" for an image without a commit label.
print_versions() {
    local image app_id app_status app_restarts app_image app_image_name app_commit previous=''
    image="$(basename "$PWD")-app"
    inspect_app || die "cannot read the container of the app"
    # The record is not about an app that was started by hand or by a deploy that did
    # not end.
    if [[ -n $app_commit && $(image_id "$image:deployed") == "$app_image" ]] && previous=$(image_commit "$image:previous"); then
        previous=${previous:-unknown}
    fi
    echo "running=$app_commit"
    echo "previous=$previous"
}

main() {
    if [[ ${1:-} == --versions ]]; then
        cd "$(dirname "${BASH_SOURCE[0]}")/.."
        print_versions
        return
    fi

    local branch=${1:-} commit='' allow_older=false force=false
    [[ $branch =~ ^[a-z][a-z0-9-]*$ ]] || die "usage: deploy.sh <branch> <commit> [--allow-older] [--force]"
    shift
    if [[ -n ${SSH_ORIGINAL_COMMAND:-} && $# -eq 0 ]]; then
        commit=$SSH_ORIGINAL_COMMAND
    else
        for arg in "$@"; do
            case $arg in
                --allow-older) allow_older=true ;;
                --force) force=true ;;
                *) commit=$arg ;;
            esac
        done
    fi
    [[ $commit =~ ^[0-9a-f]{40}$ ]] || die "the commit must be a full SHA"

    cd "$(dirname "${BASH_SOURCE[0]}")/.."
    local image
    image="$(basename "$PWD")-app"

    exec 9<"$PWD"
    flock -n 9 || { log "Another deploy is in progress"; exit $BUSY; }

    if [[ -n ${SSH_ORIGINAL_COMMAND:-} ]]; then
        keep_messages_on_server
        echo "--- $(date -Is) $branch $commit"
    fi

    # --force: the tags of origin win over tags that came from another remote.
    # Without 3 and 4: the cleanup that git can leave behind would hold the SSH
    # connection open.
    git fetch --quiet --force --tags origin "+refs/heads/$branch:refs/remotes/origin/$branch" 3>&- 4>&- \
        || die "cannot fetch $branch from origin, so nothing was changed"
    git merge-base --is-ancestor "$commit" "refs/remotes/origin/$branch" 2>/dev/null \
        || die "$commit is not on $branch"
    git cat-file -e "$commit:scripts/deploy.sh" 2>/dev/null \
        || die "$commit is older than this script: deploy it by hand (docs/deployment.md)"

    # Only the label says which commit runs: the checkout can be at another one.
    local app_id app_status app_restarts app_image app_image_name app_commit app_state
    read_app || { explain_compose; die "cannot read the container of the app, so nothing was changed"; }
    local state=$app_state old_image=$app_image old_commit=$app_commit old_checkout old_name
    old_checkout=$(git rev-parse HEAD)
    old_name=${old_commit:-"the app without a commit label (checkout: $old_checkout)"}

    if [[ $commit == "$old_commit" ]]; then
        if [[ $state == healthy ]]; then
            # As for a restart below: finish, also without the SSH connection.
            trap '' PIPE HUP
            log "$commit is already running"
            install_jobs "$branch" "$commit"
            # The deploy that started it did not end.
            if [[ $(image_id "$image:deployed") != "$app_image" ]]; then
                record_deployed "$image" "$commit"
                remove_images "$image" "$commit"
            fi
            exit 0
        fi
        log "$commit is deployed, but the app is $state"
    # Two merges can finish their checks in the wrong order.
    elif [[ -n $old_commit && $allow_older == false ]] && git merge-base --is-ancestor "$commit" "$old_commit" 2>/dev/null; then
        log "Skipped: the deployed commit $old_commit already contains $commit"
        [[ $state == healthy ]] || warn "The app is $state. Deploy $old_commit again, or a newer commit."
        exit 0
    fi

    # Going back to the version of the record needs no build.
    if [[ $(image_commit "$image:previous") == "$commit" ]]; then
        docker tag "$image:previous" "$image:$commit"
    fi

    # Build while the old app still works. A retry finds the image and skips this.
    if ! docker image inspect "$image:$commit" >/dev/null 2>&1; then
        local free_gb
        free_gb=$(df --output=avail -BG "$(docker info -f '{{.DockerRootDir}}')" | tail -1 | tr -dc 0-9)
        ((free_gb >= MIN_FREE_GB)) || die "only $free_gb GB free on the Docker disk: clean up before a build"
        local version
        version=$(git describe --tags --always "$commit")
        log "Building $version ($commit)"
        git archive "$commit" | docker build --progress plain --label "$LABEL=$commit" \
            --build-arg "VERSION=$version" --build-arg "GIT_COMMIT=$commit" -t "$image:$commit" - >&3 2>&1 \
            || die "the image of $commit did not build, so nothing was restarted"
    fi

    if [[ $force == false && $state != none ]]; then
        local unfinished
        # Asked in each state: an app that was down can recover during the build.
        if unfinished=$(unfinished_tasks); then
            if [[ ${unfinished%% *} != 0 ]]; then
                log "Waiting for tasks: $unfinished"
                exit $BUSY
            fi
        elif [[ $state == healthy || $state == silent ]]; then
            explain_compose
            die "cannot read the running tasks, so nothing was restarted (--force skips this check)"
        else
            log "The app is $state, so it holds no tasks"
        fi
    fi

    # "up" does nothing for a container that fits, also when the app in it is down.
    local up_options=()
    [[ $state == healthy || $state == none ]] || up_options=(--force-recreate)

    # From here to the end the script must finish, also without its SSH connection.
    trap '' PIPE HUP
    [[ $state != none ]] || old_name=nothing
    log "Replacing $old_name with $commit"
    prepare_record "$image" "$commit" || die "cannot record the version that $commit replaces, so nothing was restarted"
    git checkout --quiet --detach "$commit" || die "cannot check out $commit, so nothing was restarted"
    docker tag "$image:$commit" "$image:latest" || die "cannot tag the image of $commit, so nothing was restarted"
    if ! start_app "$image:$commit" "${up_options[@]}"; then
        # Cut, because one line of the app has no limit.
        docker logs --tail 40 "$app_id" 2>&1 | tail -c 100000 || true
        [[ -n $old_image ]] || die "$commit did not start, and there is no earlier image"
        log "$commit did not start. Going back to $old_name"
        # The image first, and no failure ends this: the earlier app must get its start.
        docker tag "$old_image" "$image:latest" || log "Cannot put the earlier image back"
        git checkout --quiet --detach "$old_checkout" || log "Cannot put the checkout back to $old_checkout$([[ ! -e .git/index.lock ]] || echo ": .git/index.lock is there")"
        start_app "$old_image" || die "the earlier app is not healthy either: the environment is DOWN"
        docker rmi "$image:$commit" >/dev/null || true
        die "$commit was not deployed. $old_name is running again"
    fi
    log "Deployed $(git describe --tags --always "$commit") ($commit)"
    record_deployed "$image" "$commit"
    install_jobs "$branch" "$commit"

    if [[ -n $old_image ]] && ! git diff --quiet "${old_commit:-$old_checkout}" "$commit" -- docker/pgsync docker/otelcol docker-compose.yml; then
        warn "This deploy restarted only the app, and it changes docker-compose.yml, PGSync or the log collector. See docs/deployment.md, 'Changes that a deploy does not apply'."
    fi

    remove_images "$image" "$commit"
}

# One line, read before anything runs: the checkout replaces this file midway.
main "$@"; exit
