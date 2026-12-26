#!/bin/sh
# Bakes the OS image cloud hosts boot from: a Hetzner Cloud snapshot of Debian 13 with Docker, the
# Aftermath image and Caddy already on it, so a waking host downloads nothing.
#
#   HETZNER_TOKEN=… sh infra/cloud-host/bake-image.sh ghcr.io/<owner>/aftermath-host:<version>
#
# It makes one small server for a few minutes, snapshots it, deletes it (also when it fails) and
# prints the snapshot's id: set HETZNER_OS_IMAGE to it and CLOUD_IMAGE to the image, together. Older
# snapshots are left alone (each is billed per GB-month): delete them once no host needs them.
# A snapshot belongs to one Hetzner project: bake once in each.
#
#   BAKE_LOCATION       default fsn1 (the snapshot works in every location)
#   BAKE_SERVER_TYPE    default cpx22. Its disk is the smallest a host may have: keep it at 80 GB
#   REGISTRY_USER, REGISTRY_TOKEN   for a private image (read-only token; not kept in the snapshot)
#
# Needs curl and jq.
set -eu

IMAGE="${1:?usage: bake-image.sh <image>:<version>}"
: "${HETZNER_TOKEN:?set HETZNER_TOKEN (a Read & Write token of the Hetzner project)}"
API="${HETZNER_API:-https://api.hetzner.cloud/v1}"
LOCATION="${BAKE_LOCATION:-fsn1}"
TYPE="${BAKE_SERVER_TYPE:-cpx22}"
POLL="${BAKE_POLL_SECONDS:-5}"
TRIES="${BAKE_TRIES:-180}"
SERVER=""

fail() { echo "bake: $*" >&2; exit 1; }
case "$IMAGE" in *[!A-Za-z0-9._/:@-]*) fail "not an image name: $IMAGE" ;; esac
case "${REGISTRY_USER:-}${REGISTRY_TOKEN:-}" in *[!A-Za-z0-9._-]*) fail "REGISTRY_USER or REGISTRY_TOKEN has unexpected characters" ;; esac

# One API call; the token goes in through stdin, never on a command line. Says Hetzner's own words when refused.
api() { # method path [body]
  answer="$(printf 'header = "Authorization: Bearer %s"\n' "$HETZNER_TOKEN" |
    curl -sS -K - -X "$1" -H 'Content-Type: application/json' ${3:+--data-binary "$3"} "$API$2")" || fail "Hetzner did not answer ($1 $2)"
  error="$(printf %s "$answer" | jq -r '.error.message // empty')"
  [ -z "$error" ] || fail "$1 $2: $error"
  printf %s "$answer"
}

cleanup() {
  status=$?
  trap - EXIT INT TERM
  if [ -n "$SERVER" ]; then
    (api DELETE "/servers/$SERVER" >/dev/null) || echo "bake: DELETE SERVER $SERVER BY HAND: it is billed until then" >&2
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

LOGIN=":"
LOGOUT=":"
if [ -n "${REGISTRY_TOKEN:-}" ]; then
  LOGIN="printf %s '$REGISTRY_TOKEN' | docker login '${IMAGE%%/*}' -u '${REGISTRY_USER:?set REGISTRY_USER too}' --password-stdin"
  LOGOUT="docker logout '${IMAGE%%/*}'; rm -rf /root/.docker"
fi

# The server powers itself off only when every step worked: "off" is the signal that it is done.
USER_DATA="#!/bin/bash
set -euo pipefail
systemctl disable --now ssh.socket ssh.service >/dev/null 2>&1 || true
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get -y upgrade
apt-get install -y --no-install-recommends docker.io docker-cli iptables apparmor ca-certificates curl openssl unattended-upgrades
systemctl enable docker
$LOGIN
docker pull '$IMAGE'
$LOGOUT
docker pull caddy:2
docker pull restic/restic:0.18.1
docker image inspect '$IMAGE' caddy:2 restic/restic:0.18.1 >/dev/null
apt-get clean
rm -f /etc/ssh/ssh_host_*
cloud-init clean --logs
rm -rf /var/lib/cloud
truncate -s 0 /etc/machine-id
sync
poweroff
"

echo "bake: a $TYPE server in $LOCATION for $IMAGE" >&2
BODY="$(jq -n --arg name "aftermath-bake-$$" --arg type "$TYPE" --arg location "$LOCATION" --arg data "$USER_DATA" \
  '{name: $name, server_type: $type, image: "debian-13", location: $location, user_data: $data, labels: {"aftermath-bake": "server"}, public_net: {enable_ipv4: true, enable_ipv6: false}}')"
CREATED="$(api POST /servers "$BODY")"
SERVER="$(printf %s "$CREATED" | jq -r '.server.id')"

n=0
until [ "$(api GET "/servers/$SERVER" | jq -r '.server.status')" = off ]; do
  n=$((n + 1))
  [ "$n" -lt "$TRIES" ] || fail "the server never finished; its boot script stopped at an error"
  sleep "$POLL"
done

echo "bake: snapshot" >&2
TAG="$(printf %s "${IMAGE##*[:/]}" | tr -c 'A-Za-z0-9' '-' | cut -c1-60 | sed 's/^-*//; s/-*$//')"
MADE="$(api POST "/servers/$SERVER/actions/create_image" "$(jq -n --arg d "Aftermath host: $IMAGE" --arg tag "$TAG" '{type: "snapshot", description: $d, labels: {"aftermath-bake": $tag}}')")"
SNAPSHOT="$(printf %s "$MADE" | jq -r '.image.id')"
ACTION="$(printf %s "$MADE" | jq -r '.action.id')"
n=0
while :; do
  STATE="$(api GET "/actions/$ACTION" | jq -r '.action.status')"
  [ "$STATE" != success ] || break
  [ "$STATE" != error ] || fail "the snapshot failed"
  n=$((n + 1))
  [ "$n" -lt "$TRIES" ] || fail "the snapshot never finished"
  sleep "$POLL"
done

echo "bake: done. HETZNER_OS_IMAGE=$SNAPSHOT CLOUD_IMAGE=$IMAGE" >&2
echo "$SNAPSHOT"
