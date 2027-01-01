#!/usr/bin/env bash
# Runs scripts/deploy.sh against a stub app on the local Docker: a throwaway git
# repository, a bare remote and a docker-compose.yml with one small service.
#
#   scripts/deploy-test.sh [<case>...]       all cases, or the named ones
#   DEPLOY_SCRIPT=<file> scripts/deploy-test.sh   test another version of the script
#   ROLLBACK_SKILL=<file> ...                the same for the skill /rollback
#
# Everything it makes is named deploy-test-<run>-*, carries the label below, and is
# removed at the end. The stub has no network and publishes no port.
set -euo pipefail

SCRIPT=$(realpath "${DEPLOY_SCRIPT:-$(dirname "${BASH_SOURCE[0]}")/deploy.sh}")
SKILL=$(realpath "${ROLLBACK_SKILL:-$(dirname "${BASH_SOURCE[0]}")/../.claude/skills/rollback/SKILL.md}")
RUN=$(date +%s)-$$
RUN_LABEL=deploy-test.run=$RUN
WORK=$(mktemp -d)

export DEPLOY_HEALTH_TIMEOUT=20 DEPLOY_WATCH_SECONDS=6
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@localhost
export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@localhost
unset COMPOSE_PROJECT_NAME COMPOSE_FILE COMPOSE_PROFILES SSH_ORIGINAL_COMMAND

# By label, not by name: an image that lost its tag has no name.
remove_docker_objects() {
    docker ps -aq --filter "label=$RUN_LABEL" | xargs -r docker rm -f >/dev/null || true
    docker image ls -aq --filter "label=$RUN_LABEL" | sort -u | xargs -r docker rmi -f >/dev/null || true
}
cleanup() {
    remove_docker_objects
    rm -rf "$WORK"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# --- The stub ---------------------------------------------------------------

# The .env wins over the commit, as a wrong .env does for the real app.
write_stub() {
    mkdir -p scripts
    cp "$SCRIPT" scripts/deploy.sh
    echo .env >.gitignore
    cat >docker-compose.yml <<'YML'
services:
  app:
    build: .
    init: true
    network_mode: none
    env_file: [.env]
    restart: unless-stopped
YML
    cat >Dockerfile <<DOCKERFILE
FROM node:20-alpine
LABEL $RUN_LABEL
WORKDIR /app
COPY server.js behaviour build.sh ./
RUN sh build.sh
CMD ["node", "server.js"]
DOCKERFILE
    echo : >build.sh
    cat >server.js <<'JS'
const fs = require('fs');
const behaviour = process.env.BEHAVIOUR || fs.readFileSync('behaviour', 'utf8').trim();
const serve = (tasks) => require('http').createServer((req, res) => {
    res.end(JSON.stringify(req.url === '/tasks' ? { running: tasks, queued: [] } : {}));
}).listen(process.env.PORT);
const crash = () => { console.error('stub: crash'); setTimeout(() => process.exit(1), 200); };
// Crashes during the first 3 seconds of the container, then works on a task.
const recover = () => {
    try { fs.writeFileSync('first-start', String(Date.now()), { flag: 'wx' }); } catch {}
    Date.now() - Number(fs.readFileSync('first-start', 'utf8')) < 3000 ? crash() : serve([{ taskType: 'stub' }]);
};
({
    ok: () => serve([]),
    busy: () => serve([{ taskType: 'stub' }]),
    slow: () => setTimeout(() => serve([]), 8000),
    late: () => setTimeout(() => serve([]), 4000),
    silent: () => setInterval(() => {}, 1000),
    crash,
    recover,
    flood: () => process.stderr.write('x'.repeat(4e6) + '\n', crash),
})[behaviour]();
JS
}

env_file() { printf '%s\n' PORT=3000 'API_TOKENS=["test"]' "$@" >.env; }

# commit <behaviour> [<build command>]: a new commit on main of the remote.
commit() {
    (
        cd "$WORK/$NAME/source"
        echo "$1" >behaviour
        echo "${2:-:}" >build.sh
        git add -A
        git commit --quiet --allow-empty -m "$1"
        git push --quiet origin main
        git rev-parse HEAD
    )
}

# The checkout on the server, in a folder with the name of the case.
new_case() {
    NAME=$1
    mkdir "$WORK/$NAME"
    git init --quiet --bare -b main "$WORK/$NAME/remote.git"
    git init --quiet -b main "$WORK/$NAME/source"
    cd "$WORK/$NAME/source"
    git remote add origin "$WORK/$NAME/remote.git"
    write_stub
    A=$(commit ok)
    git clone --quiet "$WORK/$NAME/remote.git" "$WORK/$NAME/deploy-test-$RUN-$NAME"
    cd "$WORK/$NAME/deploy-test-$RUN-$NAME"
    env_file
}

# by_hand <commit> [labelled]: a start without the script.
by_hand() {
    git fetch --quiet origin
    git checkout --quiet --detach "$1"
    docker compose build --quiet >/dev/null 2>&1
    if [[ ${2:-} == labelled ]]; then
        local image
        image=$(basename "$PWD")-app
        echo "FROM $image" | docker build --quiet --label "org.opencontainers.image.revision=$1" -t "$image" - >/dev/null
    fi
    docker compose up -d --no-build app >/dev/null 2>&1
}

# --- Actions and checks -----------------------------------------------------

deploy() {
    CODE=0
    OUTPUT=$(scripts/deploy.sh main "$@" 2>&1) || CODE=$?
}
# As the SSH key of GitHub Actions calls it.
deploy_with_key() {
    CODE=0
    OUTPUT=$(SSH_ORIGINAL_COMMAND=$1 scripts/deploy.sh "${BRANCH:-main}" 2>&1) || CODE=$?
}

# rollback_step1 <answer of /health, or "down"> [<target that the user named>]:
# runs the commands of Step 1 of the skill as they are written there, in the clone
# of a developer. "ssh" runs its command here, and "curl" gives the answer.
rollback_step1() {
    local server=$PWD bin=$WORK/$NAME/bin block
    mkdir -p "$bin"
    printf '#!/bin/sh\n[ -z "$SSH_FAILS" ] || exit 255\nshift\nexec bash -c "$1"\n' >"$bin/ssh"
    if [[ $1 == down ]]; then
        printf '#!/bin/sh\nexit 22\n' >"$bin/curl"
    else
        printf '%s' "$1" >"$bin/answer"
        printf '#!/bin/sh\ncat "%s"\n' "$bin/answer" >"$bin/curl"
    fi
    chmod +x "$bin/ssh" "$bin/curl"
    block=$(awk '/^## /{step = /^## Step 1:/} /^```/{if (step && inside) exit; inside = step && /bash/; next} step && inside' "$SKILL")
    [[ -n $block ]] || fail "the skill has no commands in Step 1"
    block=${block//<directory name>/$(basename "$server")}
    block=${block//<directory>/$server}
    block=${block//<address>/http://localhost}
    block=${block//<tag or commit>/${2:-}}
    CODE=0
    OUTPUT=$(cd "$WORK/$NAME/source" && PATH=$bin:$PATH bash -c "$block"'
        echo "RUNNING=$RUNNING."; echo "TARGET=$TARGET."' 2>&1) || CODE=$?
}
health() { echo "{\"version\":\"0.0.0\",\"commit\":\"$1\"}"; }

fail() {
    echo "  $*"
    cut -c1-300 <<<"${OUTPUT:-}" | sed 's/^/  | /'
    exit 1
}
expect_code() { [[ $CODE == "$1" ]] || fail "exit code $CODE, expected $1"; }
expect_output() { [[ $OUTPUT == *"$1"* ]] || fail "the output does not have: $1"; }
# expect_private <text>...: each text is in the file on the server, and not in the
# output, which GitHub shows to everyone.
expect_private() {
    local text
    for text in "$@"; do
        [[ $OUTPUT != *"$text"* ]] || fail "the output has: $text"
        grep -qF -- "$text" deploy.log || fail "deploy.log does not have: $text"
    done
}

app_container() {
    docker ps -aq --no-trunc --filter "label=$RUN_LABEL" \
        --filter "label=com.docker.compose.project=${PROJECT:-$(basename "$PWD")}" \
        --filter label=com.docker.compose.oneoff=False
}
restarts() { docker inspect -f '{{.RestartCount}}' "$(app_container)"; }
answers() {
    docker exec "$(app_container)" node -e '
        fetch("http://localhost:3000/health").then(() => process.exit(0), () => process.exit(1))' >/dev/null 2>&1
}
wait_until() {
    local deadline=$((SECONDS + 60))
    until "$@"; do
        ((SECONDS < deadline)) || fail "timeout: $*"
        sleep 0.2
    done
}
crash_loops() { (($(restarts) >= 3)); }
# Step 1 of the skill finds this running commit and this default target.
expect_rollback() {
    rollback_step1 "$(health "$1")"
    expect_code 0
    expect_output "RUNNING=$1."
    expect_output "TARGET=$2."
}
expect_rollback_stops() {
    [[ $CODE != 0 && $OUTPUT != *TARGET=* ]] || fail "Step 1 of the skill did not stop"
    expect_output "$1"
}
# The images of the app that the server keeps, with their commit labels.
expect_images() {
    local expected found
    expected=$(printf '%s\n' "$@" | sort)
    found=$(docker image ls -aq --no-trunc --filter "label=$RUN_LABEL" | sort -u \
        | xargs docker image inspect -f '{{with index .Config.Labels "org.opencontainers.image.revision"}}{{.}}{{else}}no-label{{end}}' | sort)
    [[ $found == "$expected" ]] || fail "the server has the images of: ${found//$'\n'/ }; expected: $*"
}
# The app of this commit runs and answers.
expect_running() {
    local label
    label=$(docker inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$(app_container)")
    [[ $label == "$1" ]] || fail "the container is of commit '$label', expected $1"
    answers || fail "the app does not answer"
}

# --- Cases ------------------------------------------------------------------

case_deploy() {
    deploy "$A"
    expect_code 0
    expect_running "$A"
    local b container
    b=$(commit ok)
    deploy_with_key "$b"
    expect_code 0
    expect_running "$b"
    container=$(app_container)
    deploy_with_key "$b"
    expect_code 0
    expect_output "already running"
    [[ $(app_container) == "$container" ]] || fail "the second run replaced the container"
    local refused
    for refused in "$A --allow-older" --versions; do
        deploy_with_key "$refused"
        expect_code 1
        expect_output "must be a full SHA"
    done
}

case_busy() {
    env_file BEHAVIOUR=busy
    deploy "$A"
    local b container
    b=$(commit ok)
    container=$(app_container)
    deploy_with_key "$b"
    expect_code 75
    expect_output "Waiting for tasks: 1 stub"
    [[ $(app_container) == "$container" ]] || fail "the container was replaced"
}

case_rollback() {
    local b c
    b=$(commit ok)
    deploy "$b"
    c=$(commit crash)
    deploy "$c"
    expect_code 1
    expect_output "$b is running again"
    expect_running "$b"
    deploy "$A"
    expect_code 0
    expect_output "Skipped"
    expect_running "$b"
    deploy "$A" --allow-older
    expect_code 0
    expect_running "$A"
}

case_lost_connection() {
    deploy "$A"
    local b
    b=$(commit crash)
    # The reader goes away in the middle of the restart.
    { scripts/deploy.sh main "$b" 2>&1 || true; } | sed -u '/Replacing/q' >/dev/null
    expect_running "$A"
}

# Docker Compose writes a warning on each call, also to a connection that is gone.
case_lost_connection_by_hand() {
    env_file 'SOME_KEY=ab$cdefTESTVALUE'
    deploy "$A"
    local b
    b=$(commit slow)
    { scripts/deploy.sh main "$b" 2>&1 || true; } | sed -u '/Replacing/q' >/dev/null
    expect_running "$b"
}

# The reader goes away before the warning about docker-compose.yml.
case_lost_connection_before_warning() {
    env_file BEHAVIOUR=busy
    deploy "$A"
    # Leaves an image that no deploy uses.
    deploy_with_key "$(commit ok)"
    expect_code 75
    env_file
    docker compose stop app >/dev/null 2>&1
    echo '# changed' >>"$WORK/$NAME/source/docker-compose.yml"
    local c
    c=$(commit ok)
    { SSH_ORIGINAL_COMMAND=$c scripts/deploy.sh main 2>&1 || true; } | sed -u '/Replacing/q' >/dev/null
    expect_running "$c"
    expect_images "$A" "$c"
}

# Compose warns about the "variable" cdefTESTVALUE.
case_private_dollar() {
    env_file 'SOME_KEY=ab$cdefTESTVALUE'
    deploy_with_key "$A"
    expect_code 0
    expect_output "Deployed"
    expect_private TESTVALUE
    echo '# changed' >>"$WORK/$NAME/source/docker-compose.yml"
    deploy_with_key "$(commit ok)"
    expect_code 0
    expect_output "::warning::This deploy restarted only the app"
    expect_private TESTVALUE
}

case_private_open_quote() {
    local b
    deploy "$A"
    b=$(commit ok)
    env_file 'SOME_KEY="abTESTVALUE'
    deploy_with_key "$b"
    expect_code 1
    expect_output "does not parse"
    expect_output "$PWD/deploy.log"
    expect_private TESTVALUE
    # A person on the server still reads it at once.
    deploy "$b"
    expect_code 1
    expect_output TESTVALUE
    # The mistake arrives after the first look at the app.
    env_file
    rm deploy.log
    printf '#!/bin/sh\necho "SOME_KEY=\\"abTESTVALUE" >>.env\n' >.git/hooks/post-checkout
    chmod +x .git/hooks/post-checkout
    deploy_with_key "$b"
    expect_code 1
    expect_output "Replacing"
    expect_output "does not parse"
    expect_output "$PWD/deploy.log"
    expect_private TESTVALUE
}

# JSON.parse quotes the value.
case_private_tokens() {
    env_file API_TOKENS=abTESTVALUE
    deploy "$A"
    expect_code 0
    deploy_with_key "$(commit ok)"
    expect_code 1
    expect_output "cannot read the running tasks"
    expect_output "$PWD/deploy.log"
    expect_private TESTVALUE
    expect_running "$A"
}

case_private_app_log() {
    local b
    deploy "$A"
    b=$(commit crash)
    deploy_with_key "$b"
    expect_code 1
    expect_output "stopped or restarted"
    expect_output "$A is running again"
    expect_output "$PWD/deploy.log"
    expect_private "stub: crash"
    deploy "$b"
    expect_code 1
    expect_output "stub: crash"
    b=$(commit silent)
    DEPLOY_HEALTH_TIMEOUT=3 deploy_with_key "$b"
    expect_code 1
    expect_output "did not answer /health in 3 seconds"
}

# A command that stops the script has its message in the file only.
case_private_other_failures() {
    local b
    deploy "$A"
    b=$(commit ok "echo in-the-build; exit 1")
    deploy_with_key "$b"
    expect_code 1
    expect_output "in-the-build"
    expect_output "did not build"
    expect_output "$PWD/deploy.log"
    # A command that the script expects to work.
    mkdir "$WORK/$NAME/bin"
    printf '#!/bin/sh\necho dfTESTVALUE >&2\nexit 3\n' >"$WORK/$NAME/bin/df"
    chmod +x "$WORK/$NAME/bin/df"
    PATH=$WORK/$NAME/bin:$PATH deploy_with_key "$b"
    expect_code 1
    expect_output "stopped with exit code 3"
    expect_output "$PWD/deploy.log"
    expect_private dfTESTVALUE
    git remote set-url origin "$WORK/TESTVALUE"
    deploy_with_key "$b"
    expect_code 1
    expect_output "cannot fetch main"
    expect_output "$PWD/deploy.log"
    expect_private TESTVALUE
    expect_running "$A"
}

case_private_file() {
    head -c 5000000 /dev/zero | tr '\0' x >deploy.log
    echo "an earlier deploy" >>deploy.log
    chmod 644 deploy.log
    deploy "$A"
    [[ $(stat -c %s deploy.log) -gt 5000000 ]] || fail "a deploy by hand changed deploy.log"
    deploy_with_key "$(commit flood)"
    expect_code 1
    [[ $(stat -c %a deploy.log) == 600 ]] || fail "deploy.log has the mode $(stat -c %a deploy.log)"
    (($(stat -c %s deploy.log) < 1500000)) || fail "deploy.log has $(stat -c %s deploy.log) bytes"
    expect_private "an earlier deploy"
    grep -q '^--- .* main ' deploy.log || fail "deploy.log does not have the new deploy"
}

case_crash_loop() {
    local b c
    b=$(commit crash)
    by_hand "$b" labelled
    wait_until crash_loops
    c=$(commit ok)
    deploy_with_key "$c"
    expect_code 0
    expect_running "$c"
}

case_wrong_env() {
    deploy "$A"
    local b
    b=$(commit ok)
    env_file BEHAVIOUR=crash
    deploy_with_key "$b"
    expect_code 1
    expect_output "the environment is DOWN"
    env_file
    deploy_with_key "$b"
    expect_code 0
    expect_running "$b"
}

case_deployed_but_down() {
    deploy "$A"
    env_file BEHAVIOUR=crash
    docker compose up -d --no-build app >/dev/null 2>&1
    wait_until crash_loops
    deploy_with_key "$A"
    expect_code 1
    env_file
    deploy_with_key "$A"
    expect_code 0
    expect_running "$A"
}

case_no_label() {
    local b
    b=$(commit ok)
    by_hand "$b"
    wait_until answers
    deploy_with_key "$b"
    expect_code 0
    expect_running "$b"
}

case_one_off() {
    deploy "$A"
    local b one_off
    one_off=$(docker compose run -d app node -e 'setInterval(() => {}, 1000)' 2>/dev/null | tail -1)
    b=$(commit slow)
    deploy_with_key "$b"
    expect_code 0
    expect_running "$b"
    [[ $(docker inspect -f '{{.State.Status}}' "$one_off") == running ]] || fail "the one-off container was stopped"
}

case_lock_file() {
    deploy "$A"
    local b
    b=$(commit crash)
    printf '#!/bin/sh\ntouch .git/index.lock\n' >.git/hooks/post-checkout
    chmod +x .git/hooks/post-checkout
    deploy_with_key "$b"
    expect_code 1
    expect_output "index.lock"
    expect_running "$A"
}

case_project_name() {
    PROJECT=deploy-test-$RUN-other
    env_file "COMPOSE_PROJECT_NAME=$PROJECT"
    by_hand "$A"
    wait_until answers
    local b container
    b=$(commit ok)
    container=$(app_container)
    deploy_with_key "$b"
    expect_code 1
    expect_output "$PROJECT-app"
    expect_output "$(basename "$PWD")-app:$b"
    [[ $(app_container) == "$container" ]] || fail "the earlier container was replaced"
    answers || fail "the earlier app does not answer"
}

case_silent() {
    env_file BEHAVIOUR=silent
    by_hand "$A" labelled
    env_file
    local b container
    b=$(commit ok)
    container=$(app_container)
    deploy_with_key "$b"
    expect_code 1
    expect_output "cannot read the running tasks"
    [[ $(app_container) == "$container" ]] || fail "the container was replaced"
    deploy_with_key "$A"
    expect_code 1
    deploy "$b" --force
    expect_code 0
    expect_running "$b"
}

# The same image and the same .env: only a new container can help.
case_force_same_commit() {
    deploy "$A"
    docker pause "$(app_container)" >/dev/null
    local container
    container=$(app_container)
    deploy "$A" --force
    expect_code 0
    expect_running "$A"
    [[ $(app_container) != "$container" ]] || fail "the container is still the paused one"
}

case_stopped() {
    local b
    b=$(commit ok)
    deploy "$b"
    docker compose stop app >/dev/null 2>&1
    deploy_with_key "$A"
    expect_code 0
    expect_output "Skipped"
    expect_output "::warning::"
    deploy_with_key "$b"
    expect_code 0
    expect_running "$b"
}

case_tasks_after_recovery() {
    local b c container
    b=$(commit recover)
    # Slower than the recovery. The name of the run keeps it out of the build cache.
    c=$(commit ok "sleep 8 # $RUN")
    by_hand "$b" labelled
    container=$(app_container)
    deploy_with_key "$c"
    expect_code 75
    [[ $(app_container) == "$container" ]] || fail "the container was replaced"
}

# Only a deploy that succeeded changes what /rollback goes back to.
case_rollback_target() {
    local b c d e
    deploy "$A"
    env_file BEHAVIOUR=busy
    b=$(commit ok)
    deploy "$b"
    expect_code 0
    expect_rollback "$b" "$A"
    c=$(commit ok)
    deploy_with_key "$c"
    expect_code 75
    expect_rollback "$b" "$A"
    env_file
    d=$(commit ok "exit 1")
    deploy "$d" --force
    expect_code 1
    expect_rollback "$b" "$A"
    d=$(commit crash)
    deploy "$d" --force
    expect_code 1
    expect_output "$b is running again"
    expect_rollback "$b" "$A"
    # A new container for the same commit replaces no version.
    docker compose stop app >/dev/null 2>&1
    deploy "$b"
    expect_code 0
    expect_rollback "$b" "$A"
    expect_images "$A" "$b"
    deploy_with_key "$c"
    expect_code 0
    expect_rollback "$c" "$b"
    e=$(commit ok)
    deploy_with_key "$e"
    expect_code 0
    expect_rollback "$e" "$c"
    expect_images "$c" "$e"
}

case_rollback_needs_no_build() {
    local a b
    a=$(commit slow)
    deploy "$a"
    b=$(commit ok)
    deploy "$b"
    # A first try fails, and the script removes the image of a failed deploy.
    DEPLOY_HEALTH_TIMEOUT=3 deploy "$a" --allow-older
    expect_code 1
    expect_output "$b is running again"
    expect_rollback "$b" "$a"
    deploy "$a" --allow-older
    expect_code 0
    expect_running "$a"
    [[ $OUTPUT != *Building* ]] || fail "the rollback built an image"
    expect_rollback "$a" "$b"
    deploy "$b"
    expect_code 0
    [[ $OUTPUT != *Building* ]] || fail "the way forward built an image"
    expect_rollback "$b" "$a"
}

case_rollback_after_stop() {
    local b c
    deploy "$A"
    b=$(commit ok)
    deploy "$b"
    docker compose stop app >/dev/null 2>&1
    c=$(commit ok)
    deploy_with_key "$c"
    expect_code 0
    expect_rollback "$c" "$b"
    expect_images "$b" "$c"
    # Without its container, nobody knows which version a deploy replaces.
    docker compose down >/dev/null 2>&1
    deploy_with_key "$(commit ok)"
    expect_code 0
    rollback_step1 "$(health "$(git rev-parse HEAD)")"
    expect_rollback_stops "no earlier version"
}

case_rollback_no_label() {
    local b c
    by_hand "$A"
    wait_until answers
    b=$(commit ok)
    deploy_with_key "$b"
    expect_code 0
    expect_images no-label "$b"
    rollback_step1 "$(health "$b")"
    expect_rollback_stops "not known"
    # The way by hand of docs/deployment.md.
    local image
    image=$(basename "$PWD")-app
    docker tag "$image:previous" "$image:latest"
    docker compose up -d --no-build --no-deps app >/dev/null 2>&1
    wait_until answers
    [[ $(docker inspect -f '{{.Image}}' "$(app_container)") == "$(docker image inspect -f '{{.Id}}' "$image:previous")" ]] \
        || fail "the way by hand did not start the earlier image"
    deploy_with_key "$b"
    expect_code 0
    expect_images no-label "$b"
    c=$(commit ok)
    deploy_with_key "$c"
    expect_code 0
    expect_rollback "$c" "$b"
    expect_images "$b" "$c"
}

# The script did not see this deploy, so its record is not about the app that runs.
case_rollback_after_by_hand() {
    local b c
    deploy "$A"
    b=$(commit ok)
    deploy "$b"
    c=$(commit ok)
    by_hand "$c"
    wait_until answers
    rollback_step1 "$(health "$c")"
    expect_rollback_stops "no earlier version"
}

# deploy_killed <commit>: the script dies when Compose has made the new container.
# The commit must be "late", so that the script still waits for its answer.
deploy_killed() {
    local pid
    scripts/deploy.sh main "$1" >/dev/null 2>&1 &
    pid=$!
    wait_until container_is_of "$1"
    kill -9 "$pid"
    wait "$pid" 2>/dev/null || true
    wait_until answers
}
container_is_of() {
    [[ $(docker inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$(app_container)" 2>/dev/null) == "$1" ]]
}

# deploy_down <commit> <commit that runs>: the app crashes, and the .env does not parse
# when the script goes back.
deploy_down() {
    env_file BEHAVIOUR=crash
    printf '#!/bin/sh\n[ "$2" != %s ] || echo "SOME_KEY=\\"open" >>.env\n' "$2" >.git/hooks/post-checkout
    chmod +x .git/hooks/post-checkout
    deploy "$1"
    rm .git/hooks/post-checkout
    env_file
    expect_code 1
    expect_output "the environment is DOWN"
    container_is_of "$1" || fail "the container is not of $1"
}

case_rollback_after_kill() {
    local b c d
    deploy "$A"
    b=$(commit ok)
    deploy "$b"
    c=$(commit late)
    deploy_killed "$c"
    rollback_step1 "$(health "$c")"
    expect_rollback_stops "no earlier version"
    deploy_with_key "$c"
    expect_code 0
    expect_output "already running"
    expect_rollback "$c" "$b"
    expect_images "$b" "$c"
    # The next deploy finds an app that works, and that no deploy has finished.
    d=$(commit late)
    deploy_killed "$d"
    deploy "$(commit crash)"
    expect_code 1
    expect_rollback "$d" "$c"
    deploy "$c" --allow-older
    expect_code 0
    expect_rollback "$c" "$d"
}

case_rollback_after_failed_way_back() {
    local b c d e
    deploy "$A"
    b=$(commit ok)
    deploy "$b"
    c=$(commit ok)
    deploy_down "$c" "$b"
    rollback_step1 down
    expect_rollback_stops "no earlier version"
    deploy_with_key "$c"
    expect_code 0
    expect_rollback "$c" "$b"
    expect_images "$b" "$c"
    # The repair is a newer commit: nobody knows if the one before it ever worked.
    d=$(commit ok)
    deploy_down "$d" "$c"
    e=$(commit ok)
    deploy_with_key "$e"
    expect_code 0
    rollback_step1 "$(health "$e")"
    expect_rollback_stops "no earlier version"
    # From here on the record is right again.
    d=$(commit ok)
    deploy_with_key "$d"
    expect_rollback "$d" "$e"
}

# Nobody knows if the version that was stopped ever worked, or what ran before a
# container that somebody removed.
case_rollback_unfinished_unknown() {
    local b c d
    deploy "$A"
    b=$(commit late)
    deploy_killed "$b"
    docker compose stop app >/dev/null 2>&1
    c=$(commit ok)
    deploy "$c"
    expect_code 0
    rollback_step1 "$(health "$c")"
    expect_rollback_stops "no earlier version"
    docker compose down >/dev/null 2>&1
    d=$(commit late)
    deploy_killed "$d"
    deploy "$d"
    expect_code 0
    rollback_step1 "$(health "$d")"
    expect_rollback_stops "no earlier version"
    expect_images "$d"
}

# A crash does not prove that the version never worked: here it worked first.
case_rollback_unfinished_crashed_later() {
    local b c d
    deploy "$A"
    b=$(commit ok)
    deploy "$b"
    c=$(commit late)
    deploy_killed "$c"
    docker exec "$(app_container)" sh -c 'echo crash >behaviour'
    docker restart "$(app_container)" >/dev/null
    wait_until crash_loops
    d=$(commit ok)
    deploy_with_key "$d"
    expect_code 0
    rollback_step1 "$(health "$d")"
    expect_rollback_stops "no earlier version"
    expect_images "$d"
}

# Docker does not remove the last tag of an image that a container uses.
case_rollback_unfinished_with_one_off() {
    local b c d
    deploy "$A"
    docker compose run app true >/dev/null 2>&1
    b=$(commit ok)
    deploy "$b"
    c=$(commit late)
    deploy_killed "$c"
    docker compose stop app >/dev/null 2>&1
    d=$(commit ok)
    deploy_with_key "$d"
    expect_code 0
    rollback_step1 "$(health "$d")"
    expect_rollback_stops "no earlier version"
}

# Docker fails once, when the script records an app that works before it replaces it.
case_rollback_record_fails() {
    local b c
    deploy "$A"
    b=$(commit late)
    deploy_killed "$b"
    c=$(commit ok)
    mkdir "$WORK/$NAME/bin"
    printf '#!/bin/sh\ncase "$1 $3" in "tag "*:deployed) exit 1;; esac\nexec %s "$@"\n' "$(command -v docker)" >"$WORK/$NAME/bin/docker"
    chmod +x "$WORK/$NAME/bin/docker"
    PATH=$WORK/$NAME/bin:$PATH deploy "$c"
    expect_code 1
    expect_output "nothing was restarted"
    expect_running "$b"
    deploy_with_key "$c"
    expect_code 0
    expect_rollback "$c" "$b"
}

# An image without a label has no tag of its own that keeps it on the disk.
case_rollback_no_label_kept() {
    local b c
    by_hand "$A"
    wait_until answers
    b=$(commit late)
    deploy_killed "$b"
    docker compose stop app >/dev/null 2>&1
    c=$(commit crash)
    deploy "$c"
    expect_code 1
    expect_output "$b is running again"
    expect_images no-label "$b"
}

case_rollback_no_label_unfinished() {
    local b
    by_hand "$A"
    wait_until answers
    b=$(commit late)
    deploy_killed "$b"
    expect_images no-label "$b"
    deploy_with_key "$b"
    expect_code 0
    expect_images no-label "$b"
    rollback_step1 "$(health "$b")"
    expect_rollback_stops "not known"
}

case_rollback_running() {
    local b
    git -C "$WORK/$NAME/source" tag 2026.12.4
    git -C "$WORK/$NAME/source" push --quiet origin 2026.12.4
    deploy "$A"
    b=$(commit ok)
    # The checkout can be at another commit than the app.
    git fetch --quiet origin
    git checkout --quiet --detach "$b"
    docker compose run -d app node -e 'setInterval(() => {}, 1000)' >/dev/null 2>&1

    rollback_step1 '{"version":"2026.12.4"}' "$b"
    expect_code 0
    expect_output "RUNNING=$A."
    expect_output "TARGET=$b."
    rollback_step1 "{\"version\":\"2026.12.4\",\"commit\":\"$b\"}" 2026.12.4
    expect_code 0
    expect_output "RUNNING=$b."
    expect_output "TARGET=$A."
    rollback_step1 down "$b"
    expect_code 0
    expect_output "RUNNING=$A."

    local answer
    for answer in '' '{}' '<html>' '{"version":"no-such-tag"}'; do
        rollback_step1 "$answer" "$b"
        expect_rollback_stops "running commit"
    done
    rollback_step1 "$(health "$A")" no-such-tag
    expect_rollback_stops "no-such-tag"
    rollback_step1 "$(health "$A")" "$A"
    expect_rollback_stops "already runs"
    SSH_FAILS=1 rollback_step1 down "$b"
    expect_rollback_stops "do not answer"
    SSH_FAILS=1 rollback_step1 "$(health "$A")"
    expect_rollback_stops "cannot read the versions"
    docker rm -f "$(app_container)" >/dev/null
    rollback_step1 down "$b"
    expect_rollback_stops "running commit"
}

# The commands of docs/deployment.md, "Rollback": back to a version from before the
# script, and the checkout after it.
case_docs_before_the_script() {
    local old b container
    old=$(
        cd "$WORK/$NAME/source"
        git checkout --quiet --orphan old
        git rm --quiet --cached scripts/deploy.sh
        git commit --quiet -m "before the script"
        git tag before
        git push --quiet origin refs/tags/before
        git rev-parse HEAD
        git checkout --quiet --force main
    )
    deploy "$A"
    expect_code 0
    git fetch --quiet --tags origin
    git checkout --quiet before && docker compose up app -d --build >/dev/null 2>&1
    wait_until answers
    [[ $(git rev-parse HEAD) == "$old" && ! -e scripts/deploy.sh ]] || fail "the checkout still has the script"
    container=$(app_container)
    git checkout --quiet origin/main
    [[ $(app_container) == "$container" ]] || fail "the checkout replaced the container"
    b=$(commit ok)
    deploy_with_key "$b"
    expect_code 0
    expect_running "$b"
}

# "Changes that a deploy does not apply": a changed variable with no new commit.
case_docs_changed_variable() {
    deploy "$A"
    env_file NEW_VARIABLE=1
    deploy_with_key "$A"
    expect_output "already running"
    docker compose up -d --no-build --no-deps app >/dev/null 2>&1
    wait_until answers
    expect_running "$A"
    docker exec "$(app_container)" printenv NEW_VARIABLE >/dev/null || fail "the app does not have the variable"
}

# release <behaviour>: a new commit on main and on production of the remote.
release() {
    commit "$1"
    git -C "$WORK/$NAME/source" push --quiet origin main:production
}

# Only production has scheduled jobs, and a schedule that is not installed does not fail
# the deploy. A second run of the same commit tries again, and does not restart the app.
case_scheduled_jobs() {
    local repo b c d container not_installed jobs=$WORK/$NAME/host/etc/cron.d/opencouncil-tasks
    not_installed="::warning::The scheduled jobs of this commit are not installed"
    repo=$(dirname "$SKILL")/../../..
    export HOST_ROOT=$WORK/$NAME/host
    mkdir "$HOST_ROOT"
    mkdir "$WORK/$NAME/source/ops"
    cp "$repo"/ops/{crontab,logrotate.conf} "$WORK/$NAME/source/ops/"
    cp "$repo/scripts/install-jobs.sh" "$WORK/$NAME/source/scripts/"
    b=$(release ok)
    deploy_with_key "$b"
    expect_code 0
    [[ ! -e $jobs ]] || fail "the deploy of main installed the jobs"
    deploy_with_key "$b"
    expect_code 0
    expect_output "already running"
    [[ ! -e $jobs && $OUTPUT != *::warning::* ]] || fail "the second run on main did something for the jobs"

    # An old entry stops the install until a person removes it.
    docker rm -f "$(app_container)" >/dev/null
    echo "0 * * * * /root/poll-decisions-cron.sh" >"$HOST_ROOT/root-crontab"
    BRANCH=production deploy_with_key "$b"
    expect_code 0
    expect_output "$not_installed"
    container=$(app_container)
    BRANCH=production deploy_with_key "$b"
    expect_code 0
    expect_output "already running"
    expect_output "$not_installed"
    expect_private "/root/poll-decisions-cron.sh"
    [[ ! -e $jobs ]] || fail "the jobs are installed next to an old entry"
    rm "$HOST_ROOT/root-crontab"
    BRANCH=production deploy_with_key "$b"
    expect_code 0
    [[ $OUTPUT != *::warning::* ]] || fail "the deploy has a warning"
    cmp ops/crontab "$jobs" || fail "the second run did not install the jobs"
    [[ $(app_container) == "$container" ]] || fail "the second run replaced the container"

    # The reader goes away before the install, in each of the two paths.
    echo "# a new line" >>"$WORK/$NAME/source/ops/crontab"
    c=$(release ok)
    { scripts/deploy.sh production "$c" 2>&1 || true; } | sed -u '/Replacing/q' >/dev/null
    expect_running "$c"
    cmp ops/crontab "$jobs" || fail "a deploy without its reader did not install the jobs"
    rm -r "${HOST_ROOT:?}"/{etc,var}
    { scripts/deploy.sh production "$c" 2>&1 || true; } | true
    cmp ops/crontab "$jobs" || fail "a second run without its reader did not install the jobs"

    # The checkout has the schedule of another commit than the one that runs.
    git checkout --quiet --detach "$b"
    BRANCH=production deploy_with_key "$c"
    expect_code 0
    expect_output "::warning::The checkout on the server is at $b"
    git show "$c:ops/crontab" | cmp - "$jobs" || fail "the deploy installed the jobs of another commit"

    echo "# an edit on the host" >>"$jobs"
    echo "# one more line" >>"$WORK/$NAME/source/ops/crontab"
    c=$(release ok)
    # The second run finds the app of this commit.
    for _ in 1 2; do
        BRANCH=production deploy_with_key "$c"
        expect_code 0
        expect_running "$c"
        expect_output "$not_installed"
        expect_private "# an edit on the host"
        grep -q "an edit on the host" "$jobs" || fail "the deploy dropped the edit"
    done

    git -C "$WORK/$NAME/source" rm --quiet -r ops
    d=$(release ok)
    for _ in 1 2; do
        BRANCH=production deploy_with_key "$d"
        expect_code 0
        expect_output "::warning::This commit has no scheduled jobs"
    done
}

# --- Run --------------------------------------------------------------------

CASES=(deploy busy rollback lost_connection lost_connection_by_hand lost_connection_before_warning private_dollar
    private_open_quote private_tokens private_app_log private_other_failures private_file crash_loop wrong_env deployed_but_down no_label
    one_off lock_file project_name silent force_same_commit stopped tasks_after_recovery
    rollback_target rollback_needs_no_build rollback_after_stop rollback_no_label
    rollback_after_kill rollback_after_failed_way_back rollback_unfinished_unknown rollback_unfinished_crashed_later
    rollback_unfinished_with_one_off rollback_record_fails rollback_no_label_kept rollback_no_label_unfinished rollback_after_by_hand rollback_running docs_before_the_script docs_changed_variable
    scheduled_jobs)
(($# == 0)) || CASES=("$@")

failed=0
for name in "${CASES[@]}"; do
    started=$SECONDS
    # Not in an "if": bash would then ignore "set -e" inside the case.
    set +e
    (set -e; trap - EXIT; new_case "${name//_/-}"; "case_$name")
    code=$?
    set -e
    if ((code == 0)); then
        echo "ok    $name ($((SECONDS - started)) s)"
    else
        echo "FAIL  $name ($((SECONDS - started)) s)"
        failed=$((failed + 1))
    fi
    remove_docker_objects
done
echo "$((${#CASES[@]} - failed)) of ${#CASES[@]} passed"
((failed == 0))
