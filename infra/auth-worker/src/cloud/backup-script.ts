/*
 * What a cloud host runs to back its disk up, and to bring it back: installed on the server by its
 * first-boot script (`hetzner.ts`), outside the Aftermath container.
 *
 * `aftermath-backup` runs every hour from 15 minutes after a boot and does nothing when the last
 * backup is under 20 hours old: hosts sleep most of the day, so "every night" would never come. One
 * that is cut off by sleep is taken up again at the next boot.
 *
 * `aftermath-backup restore` fills a new disk from the last backup, once, before Aftermath starts.
 *
 * Left out: what an install brings back (node_modules, package caches). The database is copied by
 * SQLite itself, since its live files read one after the other could be torn.
 */

/** Pinned: baked into the OS image too (`infra/cloud-host/bake-image.sh`). */
export const RESTIC_IMAGE = "restic/restic:0.18.1";

const SCRIPT = `#!/bin/bash
set -euo pipefail
umask 077
AUTH="$(cat /etc/aftermath-control-plane)"
MNT=/mnt/aftermath
DATA=/home/aftermath/.aftermath
exec 9>/run/aftermath-backup.lock
flock -n 9 || exit 0
KEYS="$(mktemp /run/aftermath-backup.XXXXXX)"
trap 'rm -f "$KEYS"' EXIT
# Read once: a restore puts the old token of the backup in its place.
TOKEN="$(cat "$MNT/home/.aftermath/secrets/control-token" || true)"
ask() { printf 'authorization: Bearer %s\\n' "$TOKEN" | curl -fsS --max-time 60 -X POST -H @- "$AUTH/cloud/host/backup$1"; }
restic() { docker run --rm --cpu-shares 128 --env-file "$KEYS" -v "$MNT/home:/home/aftermath" -v /var/cache/aftermath-backup:/root/.cache/restic ${RESTIC_IMAGE} "$@"; }

if [ "\${1:-}" = restore ]; then
  [ ! -e "$MNT/.restored" ] || exit 0
  # No other server of this host runs now: any lock is one a server left when it went down.
  try() { ask "" > "$KEYS" && restic unlock --remove-all && restic restore latest --target /; }
  for wait in 10 30 60 0; do
    if try; then break; fi
    if [ "$wait" = 0 ]; then ask /failed >/dev/null; exit 1; fi
    sleep "$wait"
  done
  if [ -e "$MNT/home/.aftermath/backup.db" ]; then
    rm -f "$MNT/home/.aftermath/aftermath.db-wal" "$MNT/home/.aftermath/aftermath.db-shm"
    mv "$MNT/home/.aftermath/backup.db" "$MNT/home/.aftermath/aftermath.db"
  fi
  touch "$MNT/.restored"
  exit 0
fi

[ -z "$(find "$MNT/.backed-up" -mmin -1200 2>/dev/null)" ] || exit 0
# Not set up, or not reachable: the next hour asks again.
ask "" > "$KEYS" || exit 0
docker exec aftermath sh -c "rm -f $DATA/backup.db"
docker exec aftermath node -e 'const { DatabaseSync } = require("node:sqlite"); new DatabaseSync(process.argv[1] + "/aftermath.db").exec("VACUUM INTO \\x27" + process.argv[1] + "/backup.db\\x27")' "$DATA"
# 10: there is no backup of this host yet.
code=0; restic cat config >/dev/null 2>&1 || code=$?
[ "$code" != 10 ] || restic init
restic unlock
# The owner's GitHub sign-in is not kept: a restored host is connected again with one press.
# 3: a file went away or could not be read meanwhile; the rest is stored.
code=0
restic backup --host aftermath --one-file-system \\
  --exclude node_modules --exclude .pnpm-store --exclude /home/aftermath/.cache --exclude /home/aftermath/.npm --exclude /home/aftermath/.local/share/pnpm \\
  --exclude /home/aftermath/.config/gh \\
  --exclude "$DATA/aftermath.db" --exclude "$DATA/aftermath.db-wal" --exclude "$DATA/aftermath.db-shm" /home/aftermath || code=$?
rm -f "$MNT/home/.aftermath/backup.db"
[ "$code" = 0 ] || [ "$code" = 3 ]
# First told, then not repeated today: a backup the control plane does not know is never restored.
ask /done >/dev/null
touch "$MNT/.backed-up"
restic forget --host aftermath --group-by host --keep-daily 7 --keep-weekly 4 --prune
`;

/** The first-boot script's lines that install it; `authUrl` is the control plane. */
export const installBackup = (authUrl: string): string[] => [
  `printf %s ${authUrl} > /etc/aftermath-control-plane`,
  "cat > /usr/local/sbin/aftermath-backup <<'BACKUP'",
  SCRIPT.trimEnd(),
  "BACKUP",
  "chmod 700 /usr/local/sbin/aftermath-backup",
  "cat > /etc/systemd/system/aftermath-backup.service <<'UNIT'",
  "[Unit]",
  "After=docker.service",
  "[Service]",
  "Type=oneshot",
  "Nice=10",
  "ExecStart=/usr/local/sbin/aftermath-backup",
  "UNIT",
  "cat > /etc/systemd/system/aftermath-backup.timer <<'UNIT'",
  "[Timer]",
  "OnBootSec=15min",
  "OnUnitActiveSec=1h",
  "[Install]",
  "WantedBy=timers.target",
  "UNIT",
  "systemctl daemon-reload",
];
