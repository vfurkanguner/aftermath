import type { HostNames } from "./dns.js";
import { DiskGoneError, ProviderError, type CloudProvider, type CreateSpec, type Created, type HostRef, type SizeName, type Woken } from "./provider.js";
import { installBackup } from "./backup-script.js";
import type { WarmPool } from "./warm.js";

/*
 * Hetzner Cloud (the owner's choice, 2026-12-12), over its REST API with the Worker's
 * `HETZNER_TOKEN`. Hetzner bills a stopped server in full, so a host is:
 *
 * - a **Volume** (`am-<host id>`): the data dir — code, chats, the host's Noise identity, its
 *   secrets and control token. Kept while asleep (only it is billed then).
 * - a **Primary IPv4** (`auto_delete: false`): the public address, kept across wakes, so clients
 *   dial the same name. Billed whether assigned or not (about €0.50 a month).
 * - while awake, a **Server** on the OS image, booted by cloud-init (`cloudInit`): mounts the
 *   volume, runs the Aftermath image in Docker with its data dir there, and Caddy for TLS.
 *
 * Sleep shuts the server down and deletes it (the volume and address detach and stay). Wake makes a
 * new server on them: about a minute. Every resource carries the label `aftermath-host=<id>`, so
 * each step first looks for what an earlier, interrupted attempt made (idempotent retries), and a
 * failed creation or wake deletes what it half made.
 *
 * With `CLOUD_WARM` a wake first tries a ready server (`warm.ts`): made ahead of time, never booted.
 *
 * Hetzner has no volume snapshots: `snapshot` images the running server (its system disk, not the
 * volume's data). Backups of the volume are the host's own job (spec phase 5).
 */

export const HETZNER_API = "https://api.hetzner.cloud/v1";
export const HOST_LABEL = "aftermath-host";
/**
 * The deployment a resource belongs to (`CLOUD_DEPLOYMENT`). The orphan sweep looks only at its own
 * deployment's servers: a second deployment on the same project (staging, `wrangler dev`) never
 * touches the first one's. Without it, nothing is swept.
 */
export const DEPLOYMENT_LABEL = "aftermath-deployment";
/** A ready server's id in `cloud_warm`, in place of `HOST_LABEL` until a host gets it: the orphan sweep never sees one. */
export const WARM_LABEL = "aftermath-warm";
/**
 * Each size's x86 types, cheapest first (June 2026 prices). The cost-optimized CX types are often
 * sold out and only in the EU, so a CPX follows them. A standard host may land on an 8 vCPU / 16 GB
 * type: a host's volume ties it to one location, and a bigger server beats one that cannot wake.
 */
export const DEFAULT_SERVER_TYPES: Readonly<Record<SizeName, readonly string[]>> = {
  standard: ["cx33", "cx43", "cpx32", "cpx42"],
  large: ["cx43", "cpx42"],
};
/**
 * EU only, the default first: Helsinki sells the CPX types about 15% cheaper than Germany (December
 * 2026). The US (`ash`, `hil`) sells none of the types above, and what it has costs about twice as much.
 */
export const DEFAULT_LOCATIONS = ["hel1", "fsn1", "nbg1"];
/** Ubuntu with Docker preinstalled (a Hetzner app image). */
export const DEFAULT_OS_IMAGE = "docker-ce";
/** Errors that mean "this server type is not available here now": try the next type. */
const UNAVAILABLE = new Set(["resource_unavailable", "placement_error", "server_type_unavailable"]);
/** The same said as a bad request: a type this location never had, or one Hetzner has retired. */
const typeRefused = (error: HetznerError): boolean =>
  UNAVAILABLE.has(error.code) || ((error.code === "invalid_input" || error.code === "not_found") && /server.?type/i.test(error.message));
/** All that may reach a host from outside: Caddy (80 for its certificate, 443) and ping. No SSH. */
const FIREWALL_RULES = [
  ...["80", "443"].map((port) => ({ direction: "in", protocol: "tcp", port, source_ips: ["0.0.0.0/0", "::/0"] })),
  { direction: "in", protocol: "icmp", source_ips: ["0.0.0.0/0", "::/0"] },
];
/** Errors worth retrying as they are. */
const TRANSIENT = new Set(["locked", "conflict", "rate_limit_exceeded", "unavailable", "timeout"]);
const TRIES = 4;
const ACTION_WAIT_MS = 60_000;
const SHUTDOWN_WAIT_MS = 30_000;
/** A ready server that is not on by then is given up: the runtime allows about 30 s, and a new one must still be asked for. */
const WARM_WAIT_MS = 15_000;

export interface HetznerOptions {
  token: string;
  fetch: typeof fetch;
  /** Comma-separated per size (`HETZNER_SERVER_TYPES`, `HETZNER_SERVER_TYPES_LARGE`). */
  serverTypes?: Partial<Record<SizeName, string | undefined>> | undefined;
  /** Comma-separated (`HETZNER_LOCATIONS`). */
  locations?: string | undefined;
  osImage?: string | undefined;
  /** `CLOUD_HOST_DOMAIN`: public names are `<ip with dashes>.<domain>` (e.g. sslip.io). */
  hostDomain?: string | undefined;
  /** Our own names, before `hostDomain`'s, which each host keeps as its second one. */
  names?: HostNames | undefined;
  /** `CLOUD_DEPLOYMENT`: this deployment's id, a label on every resource it makes. */
  deployment?: string | undefined;
  /** Servers made ahead of time (`CLOUD_WARM`). */
  warm?: WarmPool | undefined;
  /** Waits between polls and retries (tests pass a no-op). */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** A Hetzner API error: its `code` decides retry, fallback or failure. */
export class HetznerError extends ProviderError {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface Action {
  id: number;
  status: "running" | "success" | "error";
  error?: { code: string; message: string } | null;
}
interface Volume {
  id: number;
  /** Deprecated in favour of `assignee`; read both. */
  server?: number | null;
  assignee?: { id: number } | null;
}
const attachedTo = (v: Volume): number | null => v.assignee?.id ?? v.server ?? null;
interface PrimaryIp {
  id: number;
  ip: string;
  assignee_id: number | null;
}
interface Server {
  id: number;
  status: string;
  public_net?: { ipv4?: { ip: string } | null } | null;
}

const list = (value: string | undefined, fallback: readonly string[]): readonly string[] => {
  const items = (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  return items.length > 0 ? items : fallback;
};

/** Single-quoted for a shell; the values are ours (ids, URLs, image refs) but quoted all the same. */
export const sq = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;

/** What bubblewrap needs of Docker (`infra/cloud-host/README.md`, "Sandbox"): the server is the boundary, not the container. */
const SANDBOX_FLAGS = ["seccomp", "apparmor", "systempaths"].map((o) => `--security-opt ${o}=unconfined`).join(" ");

/** What a host's boot script is made of, but for its secrets. */
export interface BootSpec {
  volumeId: string;
  image: string;
  publicHost: string;
  /** Its other names. */
  alsoAt?: readonly string[];
  env: Record<string, string>;
}

/**
 * The server's cloud-init script. `secret` is given only on the host's first boot: it is written
 * to the volume (the container's secrets dir, 0600, owned by its user) and never again; a server
 * made at a later wake reads it there. Nothing secret goes into the container's environment.
 */
export const cloudInit = (o: BootSpec & { secret?: Record<string, string>; restore?: boolean }): string => {
  const envFlags = Object.entries({ ...o.env, AFTERMATH_DIRECT_PORT: "8443", AFTERMATH_DIRECT_PUBLIC: o.publicHost, AFTERMATH_DIRECT_TRUST_PROXY: "1" })
    .filter(([k]) => ENV_NAME.test(k))
    .map(([k, v]) => `-e ${k}=${sq(v)}`)
    .join(" ");
  const secrets = Object.entries(o.secret ?? {})
    .filter(([k]) => ENV_NAME.test(k))
    .map(([k, v]) => {
      const file = `$SECRETS/${k.toLowerCase().replace(/^aftermath_/, "").replace(/_/g, "-")}`;
      return `${o.restore === true ? "" : `[ -e ${file} ] || `}( umask 077; printf %s ${sq(v)} > ${file}; chown 1000:1000 ${file}; chmod 600 ${file} )`;
    });
  return [
    "#!/bin/bash",
    "# Aftermath cloud host (Cloud 3): written by the control plane; runs once per server.",
    "set -euo pipefail",
    // Nobody signs in to a host: no SSH (Hetzner sets a root password when a server has no key).
    "systemctl disable --now ssh.socket ssh.service >/dev/null 2>&1 || true",
    // Ubuntu lets no unprivileged program make a user namespace; bubblewrap (the sandbox) needs one.
    "if [ -e /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]; then",
    "  echo 'kernel.apparmor_restrict_unprivileged_userns=0' > /etc/sysctl.d/60-aftermath.conf",
    "  sysctl -q -p /etc/sysctl.d/60-aftermath.conf",
    "fi",
    // A heavy build slows down before it is killed. On the system disk, which goes with the server.
    "if [ ! -e /swapfile ]; then fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap -q /swapfile && swapon /swapfile || true; fi",
    `DEV=/dev/disk/by-id/scsi-0HC_Volume_${o.volumeId}`,
    "MNT=/mnt/aftermath",
    'for i in $(seq 360); do [ -e "$DEV" ] && break; sleep 0.5; done',
    // A new volume has no filesystem yet: make one (never on a volume that has one).
    'blkid "$DEV" >/dev/null 2>&1 || mkfs.ext4 -q "$DEV"',
    // Mounted at every boot (fstab), not only this once; `nofail` lets the server boot without it.
    'mkdir -p "$MNT"',
    'grep -q "^$DEV " /etc/fstab || echo "$DEV $MNT ext4 discard,nofail,defaults 0 2" >> /etc/fstab',
    'mountpoint -q "$MNT" || mount "$MNT"',
    // Docker (and so both containers) starts only once the volume is mounted: never on an empty
    // directory of the system disk (a new identity, no control token, data lost at the next sleep).
    // Each start also keeps the containers away from the metadata service (169.254.169.254), which
    // serves this server's first-boot script, the control token in it, for the server's life.
    "mkdir -p /etc/systemd/system/docker.service.d",
    "cat > /etc/systemd/system/docker.service.d/aftermath.conf <<'UNIT'",
    "[Unit]",
    "RequiresMountsFor=/mnt/aftermath",
    "[Service]",
    "ExecStartPost=/bin/sh -c 'iptables -C DOCKER-USER -d 169.254.169.254/32 -j DROP 2>/dev/null || iptables -I DOCKER-USER -d 169.254.169.254/32 -j DROP'",
    "UNIT",
    "systemctl daemon-reload",
    // Docker is already running on this first boot: the rule now (before any container starts).
    "iptables -C DOCKER-USER -d 169.254.169.254/32 -j DROP 2>/dev/null || iptables -I DOCKER-USER -d 169.254.169.254/32 -j DROP",
    'mkdir -p "$MNT/home" "$MNT/caddy" && chown 1000:1000 "$MNT/home"',
    'SECRETS="$MNT/home/.aftermath/secrets"',
    'install -d -m 700 -o 1000 -g 1000 "$MNT/home/.aftermath" "$SECRETS"',
    ...secrets,
    ...installBackup(sq(o.env.AFTERMATH_AUTH_URL ?? "")),
    // A new disk for a host that lost its own: the last backup, then this server's secrets again.
    ...(o.restore === true ? ["/usr/local/sbin/aftermath-backup restore", ...secrets] : []),
    // The server's own access token (the headless entry needs one): made once, kept on the volume.
    '[ -e "$SECRETS/token" ] || ( umask 077; openssl rand -hex 32 > "$SECRETS/token"; chown 1000:1000 "$SECRETS/token"; chmod 600 "$SECRETS/token" )',
    "docker network create aftermath >/dev/null 2>&1 || true",
    // TLS in front (Let's Encrypt for the public name); its state lives on the volume too. Beside the
    // image's pull, not after it: its certificate is ready by the time the server answers.
    // A bare IP gets no public certificate, only Caddy's own, which the apps' TLS does not accept:
    // the deployment always names hosts (`CLOUD_HOST_DOMAIN`, default sslip.io).
    // A certificate per name: one that is not to be had does not hold the others up.
    "cat > /etc/aftermath.caddyfile <<'CADDYFILE'",
    `${[o.publicHost, ...(o.alsoAt ?? [])].join(", ")} {`,
    ...(/^[0-9.]+$|:/.test(o.publicHost) ? ["  tls internal"] : []),
    "  reverse_proxy aftermath:8443",
    "}",
    "CADDYFILE",
    'docker run -d --name caddy --restart unless-stopped --network aftermath -p 80:80 -p 443:443 -v "$MNT/caddy:/data" -v /etc/aftermath.caddyfile:/etc/caddy/Caddyfile:ro caddy:2 &',
    "CADDY=$!",
    // A baked OS image (`bake-image.sh`) already has it.
    `docker image inspect ${sq(o.image)} >/dev/null 2>&1 || docker pull ${sq(o.image)}`,
    `docker run -d --name aftermath --restart unless-stopped --network aftermath ${SANDBOX_FLAGS} -v "$MNT/home:/home/aftermath" ${envFlags} ${sq(o.image)}`,
    "systemctl enable --now aftermath-backup.timer",
    'wait "$CADDY"',
    "",
  ].join("\n");
};

export const hetznerProvider = (opts: HetznerOptions): CloudProvider => {
  const typesOf = (size: SizeName) => list(opts.serverTypes?.[size], DEFAULT_SERVER_TYPES[size]);
  const locations = list(opts.locations, DEFAULT_LOCATIONS);
  const osImage = opts.osImage?.trim() || DEFAULT_OS_IMAGE;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;

  /** One API call; transient errors are retried with backoff. 404 on a DELETE is success. */
  const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
      let response: Response;
      try {
        response = await opts.fetch(`${HETZNER_API}${path}`, {
          method,
          headers: { authorization: `Bearer ${opts.token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      } catch {
        if (attempt < TRIES) {
          await sleep(1000 * attempt);
          continue;
        }
        throw new HetznerError(0, "network", "Hetzner Cloud did not answer.");
      }
      if (response.status === 204 || (method === "DELETE" && response.status === 404)) return undefined as T;
      const parsed = (await response.json().catch(() => null)) as ({ error?: { code?: string; message?: string } } & Record<string, unknown>) | null;
      if (response.ok) return parsed as T;
      const code = parsed?.error?.code ?? `http_${response.status}`;
      if ((TRANSIENT.has(code) || response.status >= 500) && attempt < TRIES) {
        await sleep(1000 * attempt);
        continue;
      }
      // Hetzner's messages name the resource and the reason; never the token.
      throw new HetznerError(response.status, code, `Hetzner Cloud: ${parsed?.error?.message ?? `HTTP ${response.status}`} (${code}).`);
    }
  };

  /** Waits for an action to end; an action that failed is an error. */
  const settle = async (action: Action | null | undefined, waitMs = ACTION_WAIT_MS): Promise<void> => {
    if (action == null) return;
    const deadline = now() + waitMs;
    let current = action;
    while (current.status === "running") {
      if (now() >= deadline) throw new ProviderError("Hetzner Cloud is still working on it; try again in a minute.");
      await sleep(1000);
      current = (await api<{ action: Action }>("GET", `/actions/${current.id}`)).action;
    }
    if (current.status === "error") throw new HetznerError(422, current.error?.code ?? "action_failed", `Hetzner Cloud: ${current.error?.message ?? "the action failed"}.`);
  };

  const selector = (hostId: string) => `label_selector=${encodeURIComponent(`${HOST_LABEL}==${hostId}`)}`;
  const find = async <T>(kind: "servers" | "volumes" | "primary_ips" | "images", hostId: string, extra = ""): Promise<T[]> =>
    (await api<Record<string, T[]>>("GET", `/${kind}?${selector(hostId)}${extra}`))[kind] ?? [];
  const deployment = opts.deployment?.trim() || undefined;
  const labels = (hostId: string) => ({ [HOST_LABEL]: hostId, ...(deployment === undefined ? {} : { [DEPLOYMENT_LABEL]: deployment }) });
  const name = (hostId: string) => `am-${hostId.toLowerCase().replace(/[^a-z0-9-]/g, "-")}`.slice(0, 63);
  const nameOn = (domain: string, ip: string): string => `${ip.replace(/[.:]/g, "-")}.${domain}`;
  /** A host's names, the one its owner's devices try first at the front: ours only once it points there. */
  const namesOf = async (ip: string): Promise<{ publicHost: string; alsoAt: string[] }> => {
    const backup = opts.hostDomain?.trim() ? nameOn(opts.hostDomain.trim(), ip) : ip;
    if (opts.names === undefined || backup === ip) return { publicHost: backup, alsoAt: [] };
    const own = nameOn(opts.names.domain, ip);
    return opts.names.ensure(own, ip).then(
      () => ({ publicHost: own, alsoAt: [backup] }),
      (error: unknown) => {
        console.error("cloud: no name of ours for a host", error instanceof Error ? error.message : "");
        // Caddy asks for its certificate all the same: the record may be made at the next look.
        return { publicHost: backup, alsoAt: [own] };
      },
    );
  };

  const deleteServer = async (id: number | string): Promise<void> => settle((await api<{ action: Action } | undefined>("DELETE", `/servers/${id}`))?.action);

  /** A full account: ready servers (and their addresses) make room for a host's, one at a time. */
  const withRoom = async <T>(make: () => Promise<T>): Promise<T> => {
    for (;;) {
      try {
        return await make();
      } catch (error) {
        const full = error instanceof HetznerError && error.code === "resource_limit_exceeded";
        const spare = full ? ((await opts.warm?.spare().catch(() => null)) ?? null) : null;
        if (spare === null) throw error;
        await deleteServer(spare);
      }
    }
  };

  const ensureVolume = async (hostId: string, location: string, sizeGb: number): Promise<Volume> => {
    const [had] = await find<Volume>("volumes", hostId);
    if (had !== undefined) return had;
    const made = await api<{ volume: Volume; action: Action }>("POST", "/volumes", { name: name(hostId), size: sizeGb, location, labels: labels(hostId), automount: false });
    await settle(made.action);
    return made.volume;
  };

  const ensureIp = async (hostId: string, location: string): Promise<PrimaryIp> => {
    const [had] = await find<PrimaryIp>("primary_ips", hostId);
    if (had !== undefined) return had;
    const made = await withRoom(() =>
      api<{ primary_ip: PrimaryIp }>("POST", "/primary_ips", {
        name: name(hostId),
        type: "ipv4",
        location,
        assignee_type: "server",
        auto_delete: false,
        labels: labels(hostId),
      }),
    );
    return made.primary_ip;
  };

  /** The deployment's one firewall, made when missing; the owner's own changes to it are kept. */
  const ensureFirewall = async (): Promise<number> => {
    const firewallName = `aftermath-${deployment ?? "hosts"}`;
    const had = async () => (await api<{ firewalls: { id: number }[] }>("GET", `/firewalls?name=${encodeURIComponent(firewallName)}`)).firewalls[0]?.id;
    const id = await had();
    if (id !== undefined) return id;
    try {
      const labels = deployment === undefined ? {} : { [DEPLOYMENT_LABEL]: deployment };
      return (await api<{ firewall: { id: number } }>("POST", "/firewalls", { name: firewallName, labels, rules: FIREWALL_RULES })).firewall.id;
    } catch (error) {
      // Another host's creation made it meanwhile.
      const now = error instanceof HetznerError && error.code === "uniqueness_error" ? await had() : undefined;
      if (now === undefined) throw error;
      return now;
    }
  };

  /**
   * A server on the host's volume and address. When it could not be made because the host was removed
   * meanwhile, the name made for it goes too: its address may be someone else's next.
   */
  const ensureServer = (...args: Parameters<typeof serverOn>): Promise<Woken> =>
    serverOn(...args).catch(async (error: unknown) => {
      const [hostId, , , , ip] = args;
      if (opts.names !== undefined && (await find<PrimaryIp>("primary_ips", hostId).catch(() => null))?.length === 0) {
        await opts.names.remove(nameOn(opts.names.domain, ip.ip)).catch(() => console.error("cloud: a removed host's name is still there", hostId));
      }
      throw error;
    });

  /** A server of the size's first type that is to be had. */
  const newServer = async (size: SizeName, location: string, body: Record<string, unknown>): Promise<Server> => {
    const serverTypes = typesOf(size);
    let lastUnavailable: HetznerError | undefined;
    for (const serverType of serverTypes) {
      try {
        const made = await api<{ server: Server; action: Action }>("POST", "/servers", { ...body, server_type: serverType, image: osImage, location });
        await settle(made.action);
        return made.server;
      } catch (error) {
        if (error instanceof HetznerError && typeRefused(error)) {
          lastUnavailable = error;
          continue;
        }
        throw error;
      }
    }
    throw new ProviderError(
      `No server of the sizes ${serverTypes.join(", ")} is available in ${location} right now (${lastUnavailable?.code ?? "unavailable"}). Try again later.`,
    );
  };

  /** The host on a ready server: its id; null when there is none or it could not be used (it is deleted). */
  const onReady = async (hostId: string, region: string, size: SizeName, volume: Volume, ip: PrimaryIp, boot: BootSpec, firstBoot: boolean): Promise<string | null> => {
    const got = await opts.warm?.take({ hostId, region, size }, osImage, boot, firstBoot).catch(() => null);
    if (got === null || got === undefined) return null;
    const until = now() + WARM_WAIT_MS;
    const act = async (path: string, body?: unknown) => settle((await api<{ action: Action }>("POST", path, body)).action, until - now());
    try {
      // The host's by its labels first: from here on, whatever removes the host's servers removes it.
      await api("PUT", `/servers/${got.serverId}`, { labels: labels(hostId) });
      // An address is only assigned to a server that is off.
      await act(`/primary_ips/${ip.id}/actions/assign`, { assignee_id: Number(got.serverId), assignee_type: "server" });
      await act(`/volumes/${volume.id}/actions/attach`, { server: Number(got.serverId), automount: false });
      await act(`/servers/${got.serverId}/actions/poweron`);
      return got.serverId;
    } catch (error) {
      console.error("cloud: a ready server could not be used", hostId, error instanceof Error ? error.message : "");
      // It is on after all, and has the host's script: it is the host's server.
      if (!(await opts.warm!.giveUp(got.id))) return got.serverId;
      // One that cannot be deleted now keeps its row, and the tick deletes it; a new server is asked for all the same.
      await deleteServer(got.serverId).then(() => opts.warm!.forget(got.id)).catch(() => undefined);
      return null;
    }
  };

  /** An earlier attempt's server is reused. */
  const serverOn = async (
    hostId: string,
    location: string,
    size: SizeName,
    volume: Volume,
    ip: PrimaryIp,
    image: string,
    env: Record<string, string>,
    secret?: Record<string, string>,
    restore?: boolean,
    cold?: boolean,
  ): Promise<Woken> => {
    const { publicHost, alsoAt } = await namesOf(ip.ip);
    const [had] = await find<Server>("servers", hostId);
    if (had !== undefined) return { machineId: String(had.id), publicHost };
    const boot: BootSpec = { volumeId: String(volume.id), image, publicHost, alsoAt, env };
    if (cold !== true && restore !== true) {
      const ready = await onReady(hostId, location, size, volume, ip, boot, secret !== undefined);
      if (ready !== null) return { machineId: ready, publicHost };
    }
    const userData = cloudInit({ ...boot, ...(secret === undefined ? {} : { secret }), ...(restore === true ? { restore } : {}) });
    const firewall = await ensureFirewall();
    const server = await withRoom(() =>
      newServer(size, location, {
        name: name(hostId),
        volumes: [volume.id],
        automount: false,
        user_data: userData,
        labels: labels(hostId),
        firewalls: [{ firewall }],
        public_net: { enable_ipv4: true, enable_ipv6: false, ipv4: ip.id },
        start_after_create: true,
      }),
    );
    return { machineId: String(server.id), publicHost };
  };

  /** Shuts every server of the host down (briefly) and deletes it; volume and address stay. */
  const removeServers = async (hostId: string): Promise<void> => {
    for (const server of await find<Server>("servers", hostId)) {
      if (server.status === "running") {
        // A clean shutdown first (the volume's filesystem), bounded: then the delete powers it off.
        const shut = await api<{ action: Action }>("POST", `/servers/${server.id}/actions/shutdown`).catch(() => null);
        if (shut !== null) await settle(shut.action, SHUTDOWN_WAIT_MS).catch(() => undefined);
        const deadline = now() + SHUTDOWN_WAIT_MS;
        while (now() < deadline) {
          const current = await api<{ server: Server }>("GET", `/servers/${server.id}`).catch(() => null);
          if (current === null || current.server.status === "off") break;
          await sleep(2000);
        }
      }
      await deleteServer(server.id);
    }
  };

  /** Deletes everything the host has (servers, volume, address, snapshots); what is gone is skipped. */
  const removeAll = async (hostId: string): Promise<void> => {
    await removeServers(hostId);
    for (const volume of await find<Volume>("volumes", hostId)) {
      if (attachedTo(volume) !== null) await settle((await api<{ action: Action }>("POST", `/volumes/${volume.id}/actions/detach`)).action);
      await api("DELETE", `/volumes/${volume.id}`);
    }
    for (const ip of await find<PrimaryIp>("primary_ips", hostId)) {
      if (ip.assignee_id !== null) await settle((await api<{ action: Action }>("POST", `/primary_ips/${ip.id}/actions/unassign`)).action);
      // Before the address goes to someone else: our name must not lead to them.
      if (opts.names !== undefined) {
        await opts.names.remove(nameOn(opts.names.domain, ip.ip)).catch((error: unknown) => {
          console.error("cloud: a removed host's name is still there", hostId, error instanceof Error ? error.message : "");
          throw new ProviderError("A host's name could not be removed at Cloudflare. Try again in a minute.");
        });
      }
      await api("DELETE", `/primary_ips/${ip.id}`);
    }
    for (const image of await find<{ id: number }>("images", hostId, "&type=snapshot")) await api("DELETE", `/images/${image.id}`);
  };

  /** This deployment's servers with the label; none when it has no id of its own. */
  const labelled = async (label: string): Promise<{ status: string; labels: Record<string, string> }[]> => {
    if (deployment === undefined) return [];
    const found: { status: string; labels: Record<string, string> }[] = [];
    const selector = `label_selector=${encodeURIComponent(`${label},${DEPLOYMENT_LABEL}==${deployment}`)}`;
    for (let page = 1; page <= 20; page++) {
      const listed = await api<{ servers?: { status: string; labels?: Record<string, string> }[]; meta?: { pagination?: { next_page?: number | null } } }>(
        "GET",
        `/servers?${selector}&per_page=50&page=${page}`,
      );
      for (const { status, labels = {} } of listed.servers ?? []) if (labels[label] && labels[DEPLOYMENT_LABEL] === deployment) found.push({ status, labels });
      if (!listed.meta?.pagination?.next_page) break;
    }
    return found;
  };

  const wrap = <T>(work: () => Promise<T>): Promise<T> =>
    work().catch((error: unknown) => {
      throw error instanceof ProviderError ? error : new ProviderError("Hetzner Cloud could not do that.");
    });

  return {
    name: "hetzner",
    billedUnitS: 3600,
    regions: locations,

    create: (spec: CreateSpec): Promise<Created> =>
      wrap(async () => {
        try {
          const volume = await ensureVolume(spec.hostId, spec.region, spec.size.diskGb);
          const ip = await ensureIp(spec.hostId, spec.region);
          const server = await ensureServer(spec.hostId, spec.region, spec.size.name, volume, ip, spec.image, spec.env, spec.secret, false, spec.cold);
          return { machineId: server.machineId, volumeId: String(volume.id), publicHost: server.publicHost };
        } catch (error) {
          // Nothing half-made is left behind (and billed): the host is created again from scratch.
          await removeAll(spec.hostId).catch(() => undefined);
          throw error;
        }
      }),

    start: (host: HostRef, image: string, restore?: { secret: Record<string, string> }): Promise<Woken> =>
      wrap(async () => {
        const [had] = await find<Volume>("volumes", host.hostId);
        if (had === undefined && restore === undefined) throw new DiskGoneError("This host's disk is gone at Hetzner Cloud.");
        // A server of an earlier try has that try's token: this one brings its own.
        if (restore !== undefined) await removeServers(host.hostId);
        const volume = had ?? (await ensureVolume(host.hostId, host.region, host.size.diskGb));
        const ip = await ensureIp(host.hostId, host.region);
        try {
          const woken = await ensureServer(host.hostId, host.region, host.size.name, volume, ip, image, host.env, restore?.secret, restore !== undefined, host.cold);
          return { ...woken, ...(had === undefined ? { volumeId: String(volume.id) } : {}) };
        } catch (error) {
          // A server that was half made is removed; the volume and address stay for the retry.
          await removeServers(host.hostId).catch(() => undefined);
          throw error;
        }
      }),

    stop: (host: HostRef): Promise<{ machineId: string | null }> =>
      wrap(async () => {
        await removeServers(host.hostId);
        return { machineId: null };
      }),

    update: (host: HostRef, image: string, stopped: () => Promise<unknown>): Promise<Woken> =>
      wrap(async () => {
        // A server's boot script cannot change: a new image is a new server on the same volume.
        await removeServers(host.hostId);
        const [volume] = await find<Volume>("volumes", host.hostId);
        if (volume === undefined) throw new ProviderError("This host's disk is gone at Hetzner Cloud.");
        const ip = await ensureIp(host.hostId, host.region);
        await stopped();
        try {
          return await ensureServer(host.hostId, host.region, host.size.name, volume, ip, image, host.env);
        } catch (error) {
          // As in start: a server half made is removed, not left running (and billed) uncounted.
          await removeServers(host.hostId).catch(() => undefined);
          throw error;
        }
      }),

    snapshot: (host: HostRef): Promise<{ snapshotId: string }> =>
      wrap(async () => {
        const [server] = await find<Server>("servers", host.hostId);
        if (server === undefined) throw new ProviderError("Wake it first: Hetzner Cloud snapshots a running server.");
        const made = await api<{ image: { id: number }; action: Action }>("POST", `/servers/${server.id}/actions/create_image`, {
          type: "snapshot",
          description: `${name(host.hostId)} ${new Date(now()).toISOString()}`,
          labels: labels(host.hostId),
        });
        return { snapshotId: String(made.image.id) };
      }),

    deleteSnapshot: (snapshotId: string): Promise<void> =>
      wrap(async () => {
        if (!/^\d+$/.test(snapshotId)) return;
        // A 404 on DELETE is "already gone" (`api`).
        await api("DELETE", `/images/${snapshotId}`);
      }),

    serverHostIds: () =>
      wrap(async () => {
        // Servers only (never volumes, addresses or snapshots), and only this deployment's.
        return [...new Set((await labelled(HOST_LABEL)).map((s) => s.labels[HOST_LABEL]!))];
      }),

    ...(deployment === undefined
      ? {}
      : {
          warm: {
            osImage,
            make: (spec) =>
              wrap(async () => {
                const server = await newServer(spec.size, spec.region, {
                  name: `am-warm-${spec.id}`,
                  user_data: spec.userData,
                  labels: { [WARM_LABEL]: spec.id, [DEPLOYMENT_LABEL]: deployment },
                  firewalls: [{ firewall: await ensureFirewall() }],
                  // Hetzner wants a server to have some network; an IPv6 is free, and goes with it.
                  public_net: { enable_ipv4: false, enable_ipv6: true },
                  start_after_create: false,
                });
                return String(server.id);
              }),
            drop: (id, serverId) =>
              wrap(async () => {
                const { servers } = await api<{ servers: Server[] }>("GET", `/servers?label_selector=${encodeURIComponent(`${WARM_LABEL}==${id}`)}`);
                for (const server of new Set([...servers.map((s) => String(s.id)), ...(serverId === null ? [] : [serverId])])) await deleteServer(server);
              }),
            list: () => wrap(async () => (await labelled(WARM_LABEL)).map((s) => ({ id: s.labels[WARM_LABEL]!, off: s.status === "off" }))),
          } satisfies CloudProvider["warm"],
        }),

    find: (hostId: string) =>
      wrap(async () => {
        const [server] = await find<Server>("servers", hostId);
        const [volume] = await find<Volume>("volumes", hostId);
        const [ip] = await find<PrimaryIp>("primary_ips", hostId);
        return {
          machineId: server === undefined ? null : String(server.id),
          volumeId: volume === undefined ? null : String(volume.id),
          publicHost: ip === undefined ? null : (await namesOf(ip.ip)).publicHost,
        };
      }),

    destroy: (host: HostRef): Promise<void> => wrap(() => removeAll(host.hostId)),
  };
};
