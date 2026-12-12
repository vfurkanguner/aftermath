#!/bin/sh
# Cloud 1 smoke test: build the image, run the Linux unit tests (the real bubblewrap ones included)
# in the build stage, boot the headless server on a fresh volume and wait for /healthz.
#
#   sh infra/cloud-host/smoke.sh            # from the repository root
#
# Needs Docker. The containers run with seccomp/AppArmor unconfined so bubblewrap can make its
# user namespaces (see README.md, "Sandbox").
set -eu

IMAGE="${IMAGE:-aftermath-host:smoke}"
NAME="aftermath-smoke-$$"
VOLUME="aftermath-smoke-$$"
SECURITY="--security-opt seccomp=unconfined --security-opt apparmor=unconfined"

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
# shellcheck disable=SC2086
docker run --rm $SECURITY --user 1000:1000 -e HOME=/tmp/home -w /src/packages/server "$IMAGE-build" \
  sh -c 'mkdir -p "$HOME" && npx vp test run src/sandbox src/headless src/kanban/seatbelt-profile.test.ts src/kanban/harness-failures.test.ts'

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
echo "== the claude CLI and git are on PATH"
docker exec "$NAME" sh -c 'claude --version && git --version'
echo "== ok"
