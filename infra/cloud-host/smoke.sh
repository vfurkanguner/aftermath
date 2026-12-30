#!/bin/sh
# Cloud 1 smoke test: build the image, run the Linux unit tests (the real bubblewrap ones included)
# in the build stage, boot the headless server on a fresh volume and wait for /healthz, then run the
# `aftermath` CLI in the container: install → serve → status → pair → doctor.
#
#   sh infra/cloud-host/smoke.sh            # from the repository root
#
# Needs Docker. The containers run with seccomp/AppArmor unconfined so bubblewrap can make its
# user namespaces, and with the system paths unmasked (`systempaths=unconfined`) so it can mount its
# own /proc: the kernel refuses a new procfs while Docker's masks cover parts of /proc (see
# README.md, "Sandbox").
set -eu

# The board's Test stage sets all three per run (scripts/board-e2e/outside-checks.mjs): parallel
# runs never share an image tag, and it removes what a stopped run left behind.
IMAGE="${IMAGE:-aftermath-host:smoke}"
NAME="${SMOKE_NAME:-aftermath-smoke-$$}"
VOLUME="${SMOKE_VOLUME:-aftermath-smoke-$$}"
SECURITY="--security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined"

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker volume rm "$VOLUME" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

echo "== build"
docker build -f infra/cloud-host/Dockerfile --target build -t "$IMAGE-build" .
docker build -f infra/cloud-host/Dockerfile -t "$IMAGE" .

echo "== Linux unit tests (platform switches, secrets folder, real bwrap)"
# As an unprivileged user: bubblewrap without setuid, as on the host.
# Invoke vitest directly: Vite+ 1.8's `vp test` launcher hits EACCES under uid 1000 against root-owned /src.
# The store may hold several vitest folders (one per peer set): take the first, or the rest become arguments.
# shellcheck disable=SC2086
docker run --rm $SECURITY --user 1000:1000 -e HOME=/tmp/home -w /src/packages/server "$IMAGE-build" \
  sh -c 'mkdir -p "$HOME" && set -- /src/node_modules/.pnpm/vitest@*/node_modules/vitest/vitest.mjs && node "$1" run src/sandbox src/headless src/kanban/seatbelt-profile.test.ts src/kanban/harness-failures.test.ts'

echo "== Linux board lifecycle (card → implement → review → Test → merge, with real git)"
# AFT-626: the board's own engine on Linux, as a host runs it: dispatch, card runs, review verdicts,
# the Test stage's turn dispatch, worktree setup and the merge queue (real git repos in temp dirs).
# The agent is a stand-in here: the headless entry runs the packaged profile, where the e2e scripted
# agent is inert, so a real turn needs a signed-in `claude` (see README.md, "A card's Test stage").
# shellcheck disable=SC2086
docker run --rm $SECURITY --user 1000:1000 -e HOME=/tmp/home -w /src/packages/server "$IMAGE-build" \
  sh -c 'mkdir -p "$HOME" && git config --global user.email smoke@example.invalid && git config --global user.name smoke && set -- /src/node_modules/.pnpm/vitest@*/node_modules/vitest/vitest.mjs && node "$1" run src/kanban/dispatcher.test.ts src/kanban/dispatch-pass.test.ts src/kanban/card-agent.test.ts src/kanban/engine-moves.test.ts src/kanban/pipeline.test.ts src/kanban/review-tool.test.ts src/kanban/run-ended.test.ts src/kanban/test-turn-dispatch.test.ts src/kanban/worktree-setup.test.ts src/kanban/merge-one.test.ts src/kanban/merge-queue.test.ts'

echo "== headless boot"
docker volume create "$VOLUME" >/dev/null
# The access token goes in the secrets folder (0600), never on the command line.
docker run --rm -v "$VOLUME:/home/aftermath" --entrypoint sh "$IMAGE" -c \
  'umask 077 && mkdir -p "$AFTERMATH_DATA_DIR/secrets" && node -e "process.stdout.write(require(\"crypto\").randomBytes(32).toString(\"hex\"))" > "$AFTERMATH_DATA_DIR/secrets/token"'
# shellcheck disable=SC2086
docker run -d --name "$NAME" $SECURITY -v "$VOLUME:/home/aftermath" "$IMAGE" >/dev/null

i=0
until docker exec "$NAME" curl -fsS "http://127.0.0.1:4780/healthz" 2>/dev/null; do
  i=$((i + 1))
  if [ "$i" -ge 60 ]; then
    echo "server did not become ready"; docker logs "$NAME"; exit 1
  fi
  sleep 1
done
echo
echo "== server log"
docker logs "$NAME" 2>&1 | head -n 40
docker logs "$NAME" 2>&1 | grep -q "sandbox: bubblewrap ready" || { echo "bubblewrap is not usable in the container"; exit 1; }
echo "== the claude CLI, git and pnpm are on PATH"
docker exec "$NAME" sh -c 'claude --version && git --version && pnpm --version'

echo "== the aftermath CLI: install → serve → status → pair → doctor"
docker rm -f "$NAME" >/dev/null
CLI_VOLUME="$VOLUME-cli"
cleanup_cli() { docker volume rm "$CLI_VOLUME" >/dev/null 2>&1 || true; cleanup; }
trap cleanup_cli EXIT INT TERM
# A release made from the image's own server (/opt/aftermath), installed by install.sh from file://,
# on a fresh volume: no token is written by hand, the CLI makes it.
# shellcheck disable=SC2086
docker run --rm $SECURITY -v "$CLI_VOLUME:/home/aftermath" -v "$PWD/infra/cloud-host/install.sh:/tmp/install.sh:ro" \
  --entrypoint sh "$IMAGE" -c '
set -eu
case "$(uname -m)" in x86_64) arch=x64 ;; *) arch=arm64 ;; esac
rel=/tmp/rel/server-stable; stage=/tmp/stage
mkdir -p "$rel" "$stage"
cp -R /opt/aftermath/. "$stage/" && echo 0.0.0-smoke > "$stage/VERSION"
tar -czf "$rel/aftermath-server-linux-$arch.tar.gz" -C "$stage" .
sha="$(sha256sum "$rel/aftermath-server-linux-$arch.tar.gz" | cut -d" " -f1)"
printf "{\"version\":\"0.0.0-smoke\",\"assets\":{\"linux-%s\":{\"url\":\"aftermath-server-linux-%s.tar.gz\",\"sha256\":\"%s\"}}}" "$arch" "$arch" "$sha" > "$rel/latest.json"
AFTERMATH_RELEASE_URL=file:///tmp/rel sh /tmp/install.sh
# Installing again with a newer version switches `current` (mv would have followed the old link).
echo 0.0.0-smoke2 > "$stage/VERSION"
tar -czf "$rel/aftermath-server-linux-$arch.tar.gz" -C "$stage" .
sha="$(sha256sum "$rel/aftermath-server-linux-$arch.tar.gz" | cut -d" " -f1)"
printf "{\"version\":\"0.0.0-smoke2\",\"assets\":{\"linux-%s\":{\"url\":\"aftermath-server-linux-%s.tar.gz\",\"sha256\":\"%s\"}}}" "$arch" "$arch" "$sha" > "$rel/latest.json"
AFTERMATH_RELEASE_URL=file:///tmp/rel sh /tmp/install.sh
croot="$HOME/.local/share/aftermath-cli"
[ "$(readlink "$croot/current")" = versions/0.0.0-smoke2 ] || { echo "a second install did not switch current: $(readlink "$croot/current")"; exit 1; }
[ ! -e "$croot/versions/0.0.0-smoke/.current.next" ] || { echo "a stray .current.next was left in the old version"; exit 1; }
PATH="$HOME/.local/bin:$PATH"
aftermath version
aftermath serve --direct-port 8443 --public 127.0.0.1:8443 --auth-url https://auth.invalid 2>/tmp/serve.log &
i=0
until aftermath status >/dev/null 2>&1; do
  i=$((i + 1)); [ "$i" -lt 90 ] || { echo "aftermath serve did not become ready"; cat /tmp/serve.log; exit 1; }
  sleep 1
done
stat -c "%a %n" "$AFTERMATH_DATA_DIR/secrets" "$AFTERMATH_DATA_DIR/secrets/token"
[ "$(stat -c %a "$AFTERMATH_DATA_DIR/secrets/token")" = 600 ] && [ "$(stat -c %a "$AFTERMATH_DATA_DIR/secrets")" = 700 ]
aftermath status
aftermath status --json | grep -q "\"health\": \"ready\""
i=0
until aftermath pair --json >/tmp/pair.json 2>/dev/null; do
  i=$((i + 1)); [ "$i" -lt 30 ] || { echo "no pair offer"; cat /tmp/serve.log; exit 1; }
  sleep 1
done
grep -q "\"state\": \"offer\"" /tmp/pair.json
grep -q "aftermath://server?" /tmp/pair.json
aftermath pair --no-qr
aftermath doctor
# Nothing secret on the server process command line or in its log.
# (grep -f: the token is read from its file, never put in an argument itself.)
ps -eo args > /tmp/ps.txt
if grep -qF -f "$AFTERMATH_DATA_DIR/secrets/token" /tmp/ps.txt /tmp/serve.log /tmp/pair.json; then echo "the token leaked"; exit 1; fi
'
echo "== ok"
