import type { Ctx } from "../context.js";
import { NOISE_PUB } from "../directory.js";
import type { D1Database, Env } from "../env.js";
import { json } from "../http.js";
import { randomToken, sha256b64url } from "../jose.js";
import { bearer, unauthorized } from "../oidc.js";
import { allows, badRequest, forbidden, isFullOwner, type MemberGrant, membersOf, ownerFor, permissionsIn, readBody, roleOf, validName, type Action, type Owner } from "./access.js";
import { decodePermissions, type Permission } from "../../../../packages/contracts/src/team-permissions.js";
import { dayOf } from "./periods.js";
import { signedPolicyOf } from "./policy.js";
import { backupsOn, deleteBackups } from "./backups.js";
import { coversDue, coversFor } from "./cover.js";
import { countAllHours, countHours } from "./hours.js";
import { notify } from "./notices.js";
import { heldBack, heldResponse, packageOf, type PackageRow, packagesOn, termsOf } from "./packages.js";
import { freePackages, stopPaying, tendPackages } from "./payments.js";
import { DEFAULT_SIZE, DiskGoneError, isSizeName, ProviderError, SIZES, sizeOf, type CloudProvider, type CreateSpec, type HostRef, type Woken } from "./provider.js";
import { tendUnpaid } from "./unpaid.js";
import { reachedLimits } from "./usage.js";
import { claimAgain, forgetWarm, giveUpWarm, tendWarm, warmWanted } from "./warm.js";

/*
 * Cloud host lifecycle (spec 2026-12-11-aftermath-cloud-design.md, phase 3; UX decision 2).
 *
 * - Create in one click; the host gets its id, kind and a control token (as a provider secret).
 * - Sleep when idle: the host reports whether anything is happening (a turn, a test, a schedule, a
 *   person using it). After `idle_minutes` without activity the tick stops the machine; its disk is
 *   kept. A host that has a schedule due reports it (`nextWakeAt`) and the tick wakes it then.
 * - Wake on open: only `POST /cloud/hosts/<id>/wake` (a person opening it) or a due schedule start a
 *   sleeping machine. Nothing else does: the provider adapter turns the provider's own
 *   start-on-traffic off, and the apps read the state here before they dial.
 * - Image updates: a sleeping host wakes on the current image; a running one is updated on request.
 *
 * The control plane sees states, names and counters; it never reaches into a host.
 */

export type HostState = "waking" | "running" | "asleep" | "wake_failed" | "failed" | "removing";

export interface HostRow {
  id: string;
  owner_kind: Owner["kind"];
  owner_id: string;
  name: string;
  region: string;
  size: string;
  machine_id: string | null;
  volume_id: string | null;
  public_host: string | null;
  state: HostState;
  state_detail: string | null;
  state_at: number;
  image: string;
  idle_minutes: number;
  last_active_at: number;
  last_seen_at: number | null;
  wake_at: number | null;
  control_hash: string;
  auth_url: string;
  asleep_counted_at: number | null;
  sleep_requested_at: number | null;
  updating_at: number | null;
  /** When its current server was asked for (its billed hours count from about then). */
  server_started_at: number | null;
  /** Since when it has been up, for its package's hours (`hours.ts`). */
  up_since: number | null;
  /** The size of the server it has now, when that is known: `size` is what its package gives. */
  server_size: string | null;
  /** When its disk was last backed up (`backups.ts`). */
  backup_at: number | null;
  /** Set while it comes back from a backup onto a new disk, until it reports in. */
  restoring_at: number | null;
  /** Asleep after its package ended: since when, and when each warning went out (`unpaid.ts`). */
  unpaid_since: number | null;
  unpaid_warned_at: number | null;
  unpaid_last_warned_at: number | null;
  /** Its public Noise key, as it last reported it; null until it was up once. */
  noise_pub: string | null;
  created_by: string;
  created_at: number;
}

const ID_LETTERS = "abcdefghijklmnopqrstuvwxyz234567";
/**
 * A host id: `c` and 25 letters of the base32 alphabet every host's id is made of (the host runs
 * under this very id, and clients take no other). It is a provider label value and part of a server
 * name too, which must begin and end with a letter or digit.
 */
export const newHostId = (): string => `c${[...crypto.getRandomValues(new Uint8Array(25))].map((b) => ID_LETTERS[b & 31]).join("")}`;

export const DEFAULT_IDLE_MINUTES = 30;
export const IDLE_MINUTES_MIN = 5;
export const IDLE_MINUTES_MAX = 24 * 60;
/** A waking host that has not reported in this long failed to wake. */
export const WAKE_TIMEOUT_S = 10 * 60;
/** The same while its disk is filled from a backup, which takes as long as there is data. */
export const RESTORE_TIMEOUT_S = 2 * 60 * 60;
/** A ready server that has not fetched its host's script this long after it was given to it never will. */
export const WARM_GRACE_S = 90;
/** By then the request that began an update has ended or was cut off. */
const UPDATE_RUN_S = 2 * 60;
/** A host with a schedule due within this long is not put to sleep. */
export const SCHEDULE_GRACE_S = 10 * 60;
/** Heartbeats are about a minute apart; a longer gap counts at most this much host time. */
export const HEARTBEAT_GAP_MAX_S = 5 * 60;
export const HOSTS_PER_OWNER = 3;
const HOST_PATH = /^\/cloud\/hosts\/([A-Za-z0-9_-]{8,64})(?:\/(wake|sleep|snapshot|update))?$/;

export const image = (env: Env): string | null => (env.CLOUD_IMAGE?.trim() ? env.CLOUD_IMAGE.trim() : null);

const notSetUp = (): Response => json(503, { error: "cloud_not_set_up", error_description: "Cloud hosts are not set up on this server." });

const providerMessage = (error: unknown): string =>
  error instanceof ProviderError && error.message !== "" ? error.message.slice(0, 200) : "The cloud provider did not answer.";

export const view = (row: HostRow, env: Env, permissions: readonly Permission[]) => ({
  hostId: row.id,
  owner: { kind: row.owner_kind, id: row.owner_id },
  /** The caller's permissions here; `role` is derived from them (a preset's name or "custom"). */
  role: roleOf(permissions),
  permissions: [...permissions],
  name: row.name,
  region: row.region,
  size: row.size,
  state: row.state,
  stateDetail: row.state_detail,
  stateAt: row.state_at,
  /** Where to dial: only when awake. Asleep hosts are opened with `wake` first. */
  endpoint: row.state === "running" && row.public_host !== null ? `wss://${row.public_host}/noise?kind=cloud` : null,
  image: row.image,
  updateAvailable: image(env) !== null && image(env) !== row.image,
  idleMinutes: row.idle_minutes,
  lastActiveAt: row.last_active_at,
  lastSeenAt: row.last_seen_at,
  wakeAt: row.wake_at,
  backupAt: row.backup_at,
  createdAt: row.created_at,
});

const setState = (db: D1Database, id: string, state: HostState, detail: string | null, nowS: number, extra = "", values: unknown[] = []) =>
  db.prepare(`UPDATE cloud_hosts SET state = ?, state_detail = ?, state_at = ?${extra} WHERE id = ?`).bind(state, detail, nowS, ...values, id).run();

/** The host's environment (a server made at wake gets it again). Never a secret. */
const hostEnv = (id: string, authUrl: string): Record<string, string> => ({ AFTERMATH_MACHINE_KIND: "cloud", AFTERMATH_HOST_ID: id, AFTERMATH_AUTH_URL: authUrl });


/** What the provider needs to act on a host; null before it has a volume. */
const refOf = (row: HostRow): HostRef | null =>
  row.volume_id === null
    ? null
    : { hostId: row.id, region: row.region, size: sizeOf(row.size), machineId: row.machine_id, volumeId: row.volume_id, env: hostEnv(row.id, row.auth_url) };

const ALL: Permission[] = decodePermissions("project.read project.write board.manage machines.manage members.manage billing");

const hostById = (db: D1Database, id: string) => db.prepare("SELECT * FROM cloud_hosts WHERE id = ?").bind(id).first<HostRow>();

const shown = async (ctx: Ctx, row: HostRow, permissions: readonly Permission[]) => ({
  ...view(row, ctx.env, permissions),
  /** Why it can't be woken now: `hours` (used up) or `package` (it ended); null: it can. */
  held: row.state === "asleep" || row.state === "wake_failed" ? await heldBack(ctx.env, row.id, ctx.nowS) : null,
});

/** `GET /cloud/hosts`: the caller's own hosts and their teams' hosts, each with the limits reached. */
export const listHosts = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const { results } = await ctx.env.DB.prepare(
    `SELECT h.*, CASE WHEN h.owner_kind = 'account' THEN NULL ELSE m.permissions END AS member_permissions FROM cloud_hosts h
     LEFT JOIN team_members m ON h.owner_kind = 'team' AND m.team_id = h.owner_id AND m.account_id = ?
     WHERE (h.owner_kind = 'account' AND h.owner_id = ?) OR m.account_id IS NOT NULL ORDER BY h.created_at`,
  )
    .bind(who.sub, who.sub)
    .all<HostRow & { member_permissions: string | null }>();
  retryWhileWaiting(ctx, results);
  const hosts = await Promise.all(
    results.map(async (row) => ({
      ...(await shown(ctx, row, row.member_permissions === null ? ALL : decodePermissions(row.member_permissions))),
      limitsReached: await reachedLimits(ctx.env.DB, { kind: row.owner_kind, id: row.owner_id }, ctx.nowS),
    })),
  );
  return json(200, { hosts, cloud: { setUp: ctx.cloud !== null && image(ctx.env) !== null, regions: ctx.cloud?.regions ?? [] } });
};

/**
 * `POST /cloud/hosts` `{ name, teamId?, region?, size?, packageId? }`: creates a host for the caller or
 * their team. Where packages are sold it needs a paid one without a host, and gets that one's size.
 */
export const createHost = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const provider = ctx.cloud;
  const img = image(ctx.env);
  if (provider === null || img === null) return notSetUp();
  const body = await readBody(ctx);
  if (body instanceof Response) return body;
  if (!validName(body.name)) return badRequest("name is required (up to 100 characters)");
  const owner = ownerFor(who.sub, body.teamId);
  if (owner === null) return badRequest("teamId is malformed");
  const db = ctx.env.DB;
  if (!allows(await permissionsIn(db, who.sub, owner), "manage")) return forbidden("creating the team's machines needs the machines permission");
  const region = body.region === undefined ? provider.regions[0] : body.region;
  if (typeof region !== "string" || !provider.regions.includes(region)) return badRequest(`region is one of: ${provider.regions.join(", ")}`);
  const asked = body.size === undefined ? DEFAULT_SIZE : body.size;
  if (!isSizeName(asked)) return badRequest(`size is one of: ${Object.keys(SIZES).join(", ")}`);
  const count = await db.prepare("SELECT COUNT(*) AS n FROM cloud_hosts WHERE owner_kind = ? AND owner_id = ?").bind(owner.kind, owner.id).first<{ n: number }>();
  if ((count?.n ?? 0) >= HOSTS_PER_OWNER) return json(409, { error: "too_many_hosts", error_description: `At most ${HOSTS_PER_OWNER} cloud hosts.` });
  let size: string = asked;
  let packageId: string | null = null;
  if (packagesOn(ctx.env)) {
    const p = (await freePackages(ctx.env, owner, ctx.nowS)).find((f) => body.packageId === undefined || f.id === body.packageId);
    if (p === undefined) return heldResponse("package");
    packageId = p.id;
    size = p.size;
  }
  const id = await insertHost(ctx, { owner, name: (body.name as string).trim(), region, size, createdBy: who.sub, packageId });
  if (id === null) return heldResponse("package");
  return json(202, { host: await shown(ctx, (await hostById(db, id))!, (await permissionsIn(db, who.sub, owner))!) });
};

/** Stores a new host and has the provider make it after the answer. Null: its package runs another host by now, or there is no image. */
export const insertHost = async (
  ctx: Ctx,
  { owner, name, region, size: named, createdBy, packageId }: { owner: Owner; name: string; region: string; size: string; createdBy: string; packageId: string | null },
): Promise<string | null> => {
  const db = ctx.env.DB;
  const provider = ctx.cloud;
  const img = image(ctx.env);
  if (provider === null || img === null) return null;
  const size = sizeOf(named);
  const id = newHostId();
  const controlToken = randomToken(32);
  const idle = Number(ctx.env.CLOUD_IDLE_MINUTES ?? DEFAULT_IDLE_MINUTES);
  const idleMinutes = Number.isInteger(idle) && idle >= IDLE_MINUTES_MIN && idle <= IDLE_MINUTES_MAX ? idle : DEFAULT_IDLE_MINUTES;
  const controlHash = await sha256b64url(controlToken);
  // The package takes the host first, and the host is only stored if it did: two at once make one.
  const [, made] = await db.batch([
    db.prepare("UPDATE cloud_packages SET host_id = ?, wants_host = NULL WHERE id = ? AND host_id IS NULL").bind(id, packageId),
    db
      .prepare(
        `INSERT INTO cloud_hosts (id, owner_kind, owner_id, name, region, size, server_size, state, state_at, image, idle_minutes, last_active_at, control_hash, auth_url, created_by, created_at, server_started_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?6, 'waking', ?7, ?8, ?9, ?7, ?10, ?11, ?12, ?7, ?7 WHERE ?13 IS NULL OR EXISTS (SELECT 1 FROM cloud_packages WHERE id = ?13 AND host_id = ?1)`,
      )
      .bind(id, owner.kind, owner.id, name, region, size.name, ctx.nowS, img, idleMinutes, controlHash, ctx.issuer, createdBy, packageId),
  ]);
  if (Number(made!.meta?.changes ?? 0) !== 1) return null;
  // The provider's work (a minute or more at Hetzner) goes on after the answer: the app gets the
  // host at once, waking. A run the runtime cuts off is finished or undone by the cron
  // (`reconcile`), which finds what it made by the host id.
  ctx.defer(() =>
    createOn(ctx, provider, { hostId: id, region, size, image: img, env: hostEnv(id, ctx.issuer), secret: { AFTERMATH_CONTROL_TOKEN: controlToken } }),
  );
  return id;
};

/** The provider half of a creation. */
const createOn = async (ctx: Ctx, provider: CloudProvider, spec: CreateSpec): Promise<void> => {
  const db = ctx.env.DB;
  try {
    const made = await provider.create(spec);
    await db.prepare("UPDATE cloud_hosts SET machine_id = ?, volume_id = ?, public_host = ? WHERE id = ?").bind(made.machineId, made.volumeId, made.publicHost, spec.hostId).run();
  } catch (error) {
    await setState(db, spec.hostId, "failed", providerMessage(error), ctx.nowS);
  }
};

/** The host at `id` when the caller may do `action` with it: the row and their role, or a response. */
const authorized = async (ctx: Ctx, id: string, action: Action): Promise<{ row: HostRow; permissions: Permission[] } | Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const row = await hostById(ctx.env.DB, id);
  const permissions = row === null ? null : await permissionsIn(ctx.env.DB, who.sub, { kind: row.owner_kind, id: row.owner_id });
  if (row === null || permissions === null) return json(404, { error: "not_found" });
  if (!allows(permissions, action)) return forbidden(action === "manage" ? "this needs the machines permission" : "this needs permission to use the team's projects");
  return { row, permissions };
};

/**
 * Wakes a sleeping (or failed-to-wake) host on the current image: the provider makes a server on
 * its volume (at Hetzner a new one: about a minute). Its storage-only time is counted up to now.
 */
const wakeRow = async (ctx: Ctx, row: HostRow, provider: CloudProvider, later: (work: () => Promise<void>) => Promise<void> = (w) => w()): Promise<void> => {
  const db = ctx.env.DB;
  const ref = refOf(row);
  if (ref === null) return;
  const img = image(ctx.env) ?? row.image;
  // Its last stretch up, if a cut-off run left it uncounted: before `state_at` moves.
  await countHours(ctx.env, row.id, row.state_at, true);
  await countAsleep(db, row, ctx.nowS);
  // The image now, not once the server is made: that write is lost when the runtime cuts the wake off.
  // Only one of two wakes at once makes the server: the other's would fail, and its cleanup delete the first's.
  const claimed = await db
    .prepare(
      `UPDATE cloud_hosts SET state = 'waking', state_detail = NULL, state_at = ?, image = ?, last_active_at = ?, server_started_at = ?, server_size = size,
       asleep_counted_at = NULL, sleep_requested_at = NULL, updating_at = NULL WHERE id = ? AND state IN ('asleep', 'wake_failed')`,
    )
    .bind(ctx.nowS, img, ctx.nowS, ctx.nowS, row.id)
    .run();
  if (claimed.meta.changes === 0) return;
  await later(() => startOn(ctx, row, ref, img, provider));
};

/**
 * A wake onto a new disk, filled from the last backup. The control token went with the old disk (only
 * its hash is here), so the host gets a new one. A try that failed is started over by the next wake.
 */
const restoreOn = async (ctx: Ctx, row: HostRow, ref: HostRef, img: string, provider: CloudProvider): Promise<Woken> => {
  const controlToken = randomToken(32);
  await ctx.env.DB.prepare("UPDATE cloud_hosts SET control_hash = ?, restoring_at = ? WHERE id = ?").bind(await sha256b64url(controlToken), ctx.nowS, row.id).run();
  return provider.start(ref, img, { secret: { AFTERMATH_CONTROL_TOKEN: controlToken } });
};

/**
 * The provider half of an update. It takes over a minute at Hetzner, longer than the runtime lets work
 * run past an answer (30 s): `updating_at` is cleared as soon as the old server is gone, so the new one's
 * reports count even when this run is cut off while it boots. Cut off before that, the cron does it again.
 */
const updateOn = (db: D1Database, id: string, ref: HostRef, img: string, provider: CloudProvider, nowS: number): Promise<unknown> =>
  provider
    .update(ref, img, () => db.prepare("UPDATE cloud_hosts SET updating_at = NULL WHERE id = ?").bind(id).run())
    .then(
      (woken) => db.prepare("UPDATE cloud_hosts SET machine_id = ?, public_host = ? WHERE id = ?").bind(woken.machineId, woken.publicHost, id).run(),
      (error: unknown) => setState(db, id, "wake_failed", providerMessage(error), nowS, ", updating_at = NULL"),
    );

/** The provider half of a wake: a server on the host's volume; its id is stored when it exists. */
const startOn = async (ctx: Ctx, row: HostRow, ref: HostRef, img: string, provider: CloudProvider): Promise<void> => {
  const db = ctx.env.DB;
  try {
    const woken = row.restoring_at === null ? await provider.start(ref, img).catch((error: unknown) => {
      if (!(error instanceof DiskGoneError) || row.backup_at === null || !backupsOn(ctx.env)) throw error;
      return restoreOn(ctx, row, ref, img, provider);
    }) : await restoreOn(ctx, row, ref, img, provider);
    await db
      .prepare("UPDATE cloud_hosts SET machine_id = ?, volume_id = COALESCE(?, volume_id), public_host = ? WHERE id = ?")
      .bind(woken.machineId, woken.volumeId ?? null, woken.publicHost, row.id)
      .run();
  } catch (error) {
    await setState(db, row.id, "wake_failed", providerMessage(error), ctx.nowS);
  }
};

/**
 * Starts again, on a new server, each host whose ready server never fetched its script (its hand-over was
 * cut off, or it did not boot). Before `reconcile`, which would take such a server for a host's own.
 */
const retryUnbooted = async (ctx: Ctx, provider: CloudProvider): Promise<void> => {
  const db = ctx.env.DB;
  if (provider.warm === undefined) return;
  const { results } = await db
    .prepare("SELECT id, server_id, host_id FROM cloud_warm WHERE host_id IS NOT NULL AND fetched_at IS NULL AND claimed_at <= ?")
    .bind(ctx.nowS - WARM_GRACE_S)
    .all<{ id: string; server_id: string; host_id: string }>();
  for (const w of results) {
    try {
      // Its secret is worth nothing from here on; of two runs at once, one goes on.
      if (!(await giveUpWarm(db, w.id, ctx.nowS))) continue;
      try {
        await provider.warm.drop(w.id, w.server_id);
      } catch (error) {
        // It holds the host's disk and label still: the next run tries again, and its secret stays dead.
        await claimAgain(db, w.id, w.host_id);
        throw error;
      }
      await forgetWarm(db, w.id);
      const row = await hostById(db, w.host_id);
      // Removed, up, on another server, or in a later wake, whose own run may be making one now.
      if (row === null || row.state !== "waking" || row.state_at > ctx.nowS - WARM_GRACE_S || (await provider.find(row.id)).machineId !== null) continue;
      const ref = refOf(row);
      if (row.last_seen_at !== null && ref !== null) {
        await startOn(ctx, row, { ...ref, cold: true }, row.image, provider);
        continue;
      }
      // Never up: no disk has its control token, and only the hash of the first one is known.
      const controlToken = randomToken(32);
      await db.prepare("UPDATE cloud_hosts SET control_hash = ? WHERE id = ?").bind(await sha256b64url(controlToken), row.id).run();
      const { hostId, region, size, env } = { ...anyRef(row), env: hostEnv(row.id, row.auth_url) };
      await createOn(ctx, provider, { hostId, region, size, image: row.image, env, secret: { AFTERMATH_CONTROL_TOKEN: controlToken }, cold: true });
    } catch (error) {
      console.error(`cloud: ${w.host_id} was not started again without its ready server`, error);
    }
  }
};

/** The same while its owner's app waits for it: that asks every few seconds, the cron comes every 5 minutes. */
const retryWhileWaiting = (ctx: Ctx, rows: HostRow[]): void => {
  const provider = ctx.cloud;
  if (provider?.warm === undefined || warmWanted(ctx.env).size === 0) return;
  if (rows.some((r) => r.state === "waking" && r.state_at <= ctx.nowS - WARM_GRACE_S)) ctx.defer(() => retryUnbooted(ctx, provider));
};

/**
 * The hours of a host that just went down. A server that stopped must never wait on a price: when they
 * cannot be counted (a malformed `CLOUD_PACKAGES`) the host keeps `up_since`, and a later tick counts them.
 */
const stoppedHours = (env: Env, hostId: string, untilS: number): Promise<void> =>
  countHours(env, hostId, untilS, true).catch((error: unknown) => console.error(`cloud: the hours of ${hostId} are not counted yet`, error));

const sleepRow = async (ctx: Ctx, row: HostRow, provider: CloudProvider): Promise<boolean> => {
  const ref = refOf(row);
  if (ref === null) return false;
  let kept: string | null;
  try {
    kept = (await provider.stop(ref)).machineId;
  } catch (error) {
    await ctx.env.DB.prepare("UPDATE cloud_hosts SET state_detail = ? WHERE id = ?").bind(`Could not put it to sleep: ${providerMessage(error)}`, row.id).run();
    return false;
  }
  await setState(ctx.env.DB, row.id, "asleep", null, ctx.nowS, ", machine_id = ?, asleep_counted_at = ?, sleep_requested_at = NULL", [kept, ctx.nowS]);
  await stoppedHours(ctx.env, row.id, ctx.nowS);
  return true;
};

/** What the provider is asked to act on for a host that may have no volume stored (an interrupted creation). */
const anyRef = (row: HostRow): HostRef =>
  refOf(row) ?? { hostId: row.id, region: row.region, size: sizeOf(row.size), machineId: row.machine_id, volumeId: "", env: {} };

/** Removes a host at the provider (everything it has there, found by its id), then its row. */
const removeRow = async (env: Env, row: HostRow, provider: CloudProvider, nowS: number): Promise<void> => {
  const db = env.DB;
  try {
    await provider.destroy(anyRef(row));
    await deleteBackups(env, row.id);
    // Before its row goes: the row knows since when it was up.
    await countHours(env, row.id, row.state === "removing" && row.state_at < nowS ? row.state_at : nowS, true);
  } catch (error) {
    await setState(db, row.id, "removing", `Not removed yet: ${providerMessage(error)} It is tried again in a few minutes.`, nowS);
    return;
  }
  await db.batch([db.prepare("DELETE FROM cloud_snapshots WHERE host_id = ?").bind(row.id), db.prepare("UPDATE cloud_packages SET host_id = NULL WHERE host_id = ?").bind(row.id), db.prepare("DELETE FROM cloud_hosts WHERE id = ?").bind(row.id)]);
};

/** Asleep time is storage only (the volume); counted per UTC day, at most a tick's worth at once. */
export const ASLEEP_GAP_MAX_S = 15 * 60;
const countAsleep = async (db: D1Database, row: HostRow, nowS: number): Promise<void> => {
  if (row.state !== "asleep" && row.state !== "wake_failed") return;
  const from = row.asleep_counted_at ?? row.state_at;
  const seconds = Math.max(0, Math.min(nowS - from, ASLEEP_GAP_MAX_S));
  if (seconds === 0) return;
  const disk = sizeOf(row.size).diskGb;
  await db.batch([
    db
      .prepare(
        `INSERT INTO cloud_host_time (owner_kind, owner_id, host_id, host_name, day, seconds, asleep_seconds, disk_gb) VALUES (?, ?, ?, ?, ?, 0, ?, ?)
         ON CONFLICT (host_id, day) DO UPDATE SET asleep_seconds = asleep_seconds + excluded.asleep_seconds, disk_gb = excluded.disk_gb, host_name = excluded.host_name`,
      )
      .bind(row.owner_kind, row.owner_id, row.id, row.name, dayOf(nowS), seconds, disk),
    db.prepare("UPDATE cloud_hosts SET asleep_counted_at = ? WHERE id = ?").bind(nowS, row.id),
  ]);
};

/** `/cloud/hosts/<id>[/wake|/sleep|/snapshot|/update]`. */
export const hostRoute = async (ctx: Ctx): Promise<Response | null> => {
  const match = HOST_PATH.exec(ctx.url.pathname);
  if (match === null) return null;
  const id = match[1]!;
  const verb = match[2];
  const method = ctx.request.method;
  const provider = ctx.cloud;
  const db = ctx.env.DB;
  const reply = async (permissions: Permission[], status = 200) => json(status, { host: await shown(ctx, (await hostById(db, id))!, permissions) });

  if (verb === undefined && method === "GET") {
    const auth = await authorized(ctx, id, "view");
    if (auth instanceof Response) return auth;
    retryWhileWaiting(ctx, [auth.row]);
    return reply(auth.permissions);
  }
  if (verb === undefined && method === "PATCH") {
    const auth = await authorized(ctx, id, "manage");
    if (auth instanceof Response) return auth;
    const body = await readBody(ctx);
    if (body instanceof Response) return body;
    if (body.name !== undefined && !validName(body.name)) return badRequest("name is up to 100 characters");
    const idle = body.idleMinutes;
    if (idle !== undefined && (typeof idle !== "number" || !Number.isInteger(idle) || idle < IDLE_MINUTES_MIN || idle > IDLE_MINUTES_MAX)) {
      return badRequest(`idleMinutes is a whole number from ${IDLE_MINUTES_MIN} to ${IDLE_MINUTES_MAX}`);
    }
    await db
      .prepare("UPDATE cloud_hosts SET name = COALESCE(?, name), idle_minutes = COALESCE(?, idle_minutes) WHERE id = ?")
      .bind(typeof body.name === "string" ? body.name.trim() : null, idle ?? null, id)
      .run();
    return reply(auth.permissions);
  }
  if (verb === undefined && method === "DELETE") {
    const auth = await authorized(ctx, id, "manage");
    if (auth instanceof Response) return auth;
    // A creation may still be running after its answer: a removal now could delete the volume and
    // address before its server lands, leaving that server billed with no host to find it by.
    // After the grace the cron has adopted or undone the creation, and removal is safe.
    if (auth.row.state === "waking" && auth.row.volume_id === null && auth.row.state_at > ctx.nowS - CREATE_GRACE_S) {
      return json(409, { error: "still_creating", error_description: "It is still being created. Remove it in a few minutes." });
    }
    if (provider === null) return notSetUp();
    // Whoever removes their host is not charged for another month of it. Until this one ends, the
    // package can still run a new host. One that was never created keeps its package as it is.
    const p = packagesOn(ctx.env) && auth.row.state !== "failed" ? await packageOf(ctx.env, id) : null;
    if (p !== null && !(await stopPaying(ctx, p))) {
      return json(502, { error: "not_cancelled", error_description: "Your package could not be cancelled, so nothing was removed. Try again in a minute." });
    }
    await setState(db, id, "removing", null, ctx.nowS);
    // The removal goes on after the answer; one cut off (or refused) is retried by the cron.
    ctx.defer(() => removeRow(ctx.env, { ...auth.row, state: "removing" }, provider, ctx.nowS));
    return reply(auth.permissions, 202);
  }
  if (verb === undefined || method !== "POST") return null;

  if (provider === null) return notSetUp();
  if (verb === "wake") {
    const auth = await authorized(ctx, id, "use");
    if (auth instanceof Response) return auth;
    // The answer comes at once (waking); the server is made after it (`startOn`, deferred).
    if (auth.row.state === "asleep" || auth.row.state === "wake_failed") {
      const why = await heldBack(ctx.env, id, ctx.nowS);
      if (why !== null) return heldResponse(why);
      await wakeRow(ctx, auth.row, provider, async (work) => ctx.defer(work));
    } else if (auth.row.state === "running") await db.prepare("UPDATE cloud_hosts SET last_active_at = ? WHERE id = ?").bind(ctx.nowS, id).run();
    return reply(auth.permissions);
  }
  if (verb === "sleep") {
    const auth = await authorized(ctx, id, "use");
    if (auth instanceof Response) return auth;
    // Shutting a server down takes up to half a minute: after the answer. The request is kept until
    // the host is asleep, so a run cut off (a server shut down but not deleted, still billed) is
    // finished by the cron.
    if (auth.row.state === "running" || auth.row.state === "wake_failed") {
      await db.prepare("UPDATE cloud_hosts SET sleep_requested_at = ? WHERE id = ?").bind(ctx.nowS, id).run();
      ctx.defer(() => sleepRow(ctx, auth.row, provider));
    }
    return reply(auth.permissions, 202);
  }
  const auth = await authorized(ctx, id, "manage");
  if (auth instanceof Response) return auth;
  const { row } = auth;
  if (verb === "snapshot") {
    const ref = refOf(row);
    if (ref === null) return json(409, { error: "not_ready", error_description: "This host has no disk yet." });
    try {
      const { snapshotId } = await provider.snapshot(ref);
      await db.prepare("INSERT INTO cloud_snapshots (id, host_id, provider_id, created_at) VALUES (?, ?, ?, ?)").bind(`s-${randomToken(9)}`, id, snapshotId, ctx.nowS).run();
    } catch (error) {
      return json(502, { error: "provider_error", error_description: providerMessage(error) });
    }
    // Each snapshot is billed while kept: only the newest few are, the oldest deleted (a delete the
    // provider refuses keeps its row, so it is tried again with the next snapshot).
    const { results: kept } = await db
      .prepare("SELECT id, provider_id FROM cloud_snapshots WHERE host_id = ? ORDER BY created_at DESC, rowid DESC")
      .bind(id)
      .all<{ id: string; provider_id: string }>();
    for (const old of kept.slice(SNAPSHOTS_PER_HOST)) {
      const gone = await provider.deleteSnapshot(old.provider_id).then(
        () => true,
        () => false,
      );
      if (gone) await db.prepare("DELETE FROM cloud_snapshots WHERE id = ?").bind(old.id).run();
    }
    const { results } = await db.prepare("SELECT id, created_at FROM cloud_snapshots WHERE host_id = ? ORDER BY created_at DESC").bind(id).all<{ id: string; created_at: number }>();
    return json(200, { snapshots: results.map((s) => ({ id: s.id, createdAt: s.created_at })) });
  }
  // update: a running host restarts on the current image now; a sleeping one gets it when it wakes.
  const img = image(ctx.env);
  if (img === null) return notSetUp();
  const ref = refOf(row);
  if (row.state === "running" && ref !== null && img !== row.image) {
    // A new server on the new image, after the answer; the host is waking meanwhile.
    // Until the old server is gone, heartbeats are its own (it beats until it is shut down) and must
    // not mark the host running: `updating_at` holds that.
    await setState(db, id, "waking", null, ctx.nowS, ", image = ?, updating_at = ?, server_started_at = ?, server_size = size", [img, ctx.nowS, ctx.nowS]);
    ctx.defer(() => updateOn(db, id, ref, img, provider, ctx.nowS));
    return reply(auth.permissions, 202);
  }
  return reply(auth.permissions);
};

/* ---- The host's own channel: health and usage, with its control token. ---- */

const MODEL = /^[A-Za-z0-9._:@/-]{1,100}$/;
const SPEND_MAX = 200;
const SPEND_USD_MAX = 10_000;

/**
 * `POST /cloud/host/heartbeat` (the host, about once a minute, `Authorization: Bearer <control
 * token>`): `{ active, nextWakeAt?, noisePub?, seq?, spend?: [{ accountId, model, usd }] }`. `seq` grows with
 * every report that carries spend (the host's Unix milliseconds will do); a report with a `seq` not
 * above the last counted one adds no spend, so a resent report is not counted twice. Health only: whether
 * anything is happening and what its agents spent; never content. Answers what the host needs:
 * its idle policy, the accounts it admits, and the spend limits reached (no new runs for them).
 */
export const heartbeat = async (ctx: Ctx): Promise<Response> => {
  const match = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(ctx.request.headers.get("authorization") ?? "");
  if (match === null) return unauthorized();
  const db = ctx.env.DB;
  const row = await db.prepare("SELECT * FROM cloud_hosts WHERE control_hash = ?").bind(await sha256b64url(match[1]!)).first<HostRow>();
  if (row === null) return unauthorized();
  if (row.state === "removing") return json(410, { error: "removed" });
  const body = await readBody(ctx);
  if (body instanceof Response) return body;
  if (typeof body.active !== "boolean") return badRequest("active is required");
  const nextWakeAt = body.nextWakeAt;
  if (nextWakeAt !== undefined && nextWakeAt !== null && (typeof nextWakeAt !== "number" || !Number.isInteger(nextWakeAt))) return badRequest("nextWakeAt is a Unix time or null");
  const noisePub = body.noisePub;
  if (noisePub !== undefined && (typeof noisePub !== "string" || !NOISE_PUB.test(noisePub))) return badRequest("noisePub must be a base64 public key");
  const spend = body.spend ?? [];
  if (!Array.isArray(spend) || spend.length > SPEND_MAX) return badRequest(`spend is a list (up to ${SPEND_MAX})`);
  const seq = body.seq;
  if (spend.length > 0 && (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= 0)) return badRequest("seq (a positive integer that grows with every report) is required with spend");
  const owner: Owner = { kind: row.owner_kind, id: row.owner_id };
  const members = await membersOf(db, owner);
  const memberIds = new Set(members.map((m) => m.accountId));
  // Spend of an account that is no longer one of the host's (removed from the team after its turn,
  // before this report) counts for the host's owner: it was spent on this host all the same, and
  // refusing the report would drop every other member's spend with it.
  const ownerAccount = owner.kind === "account" ? owner.id : (members.find((m) => m.role === "owner")?.accountId ?? null);
  for (const s of spend as unknown[]) {
    const e = s as { accountId?: unknown; model?: unknown; usd?: unknown };
    if (typeof e !== "object" || e === null || typeof e.accountId !== "string" || e.accountId === "") return badRequest("spend.accountId is required");
    if (typeof e.model !== "string" || !MODEL.test(e.model)) return badRequest("spend.model is malformed");
    if (typeof e.usd !== "number" || !Number.isFinite(e.usd) || e.usd < 0 || e.usd > SPEND_USD_MAX) return badRequest("spend.usd is a positive number");
  }

  const day = dayOf(ctx.nowS);
  const statements = [];
  const counted = row.last_seen_at === null ? 0 : Math.max(0, Math.min(ctx.nowS - row.last_seen_at, HEARTBEAT_GAP_MAX_S));
  if (row.state === "running" && counted > 0) {
    statements.push(
      db
        .prepare(
          `INSERT INTO cloud_host_time (owner_kind, owner_id, host_id, host_name, day, seconds) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (host_id, day) DO UPDATE SET seconds = seconds + excluded.seconds, host_name = excluded.host_name`,
        )
        .bind(owner.kind, owner.id, row.id, row.name, day, counted),
    );
  }
  // Spend is counted once per report: each insert runs only while the host's last counted report is
  // older than this one, and the batch then records this one (a resent report is a no-op).
  for (const s of spend as { accountId: string; model: string; usd: number }[]) {
    const micro = Math.round(s.usd * 1_000_000);
    const accountId = memberIds.has(s.accountId) ? s.accountId : ownerAccount;
    if (micro === 0 || accountId === null) continue;
    statements.push(
      db
        .prepare(
          `INSERT INTO cloud_spend (owner_kind, owner_id, host_id, account_id, model, day, micro_usd)
           SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM cloud_hosts WHERE id = ? AND spend_seq < ?)
           ON CONFLICT (host_id, account_id, model, day) DO UPDATE SET micro_usd = micro_usd + excluded.micro_usd`,
        )
        .bind(owner.kind, owner.id, row.id, accountId, s.model, day, micro, row.id, seq),
    );
  }
  if (spend.length > 0) statements.push(db.prepare("UPDATE cloud_hosts SET spend_seq = ? WHERE id = ? AND spend_seq < ?").bind(seq, row.id, seq));
  // A heartbeat means the host is up: waking (or asleep, if it was started at the provider) → running.
  // Not while an update replaces the server: the beat is the old server's.
  const up = row.state === "running" || (row.state === "waking" && row.updating_at === null) || row.state === "asleep" || row.state === "wake_failed";
  statements.push(
    db
      .prepare(
        `UPDATE cloud_hosts SET last_seen_at = ?, wake_at = ?, restoring_at = NULL, last_active_at = CASE WHEN ? THEN ? ELSE last_active_at END,
         state = CASE WHEN ? THEN 'running' ELSE state END, state_detail = CASE WHEN ? AND state != 'running' THEN NULL ELSE state_detail END,
         state_at = CASE WHEN ? AND state != 'running' THEN ? ELSE state_at END, up_since = CASE WHEN ? THEN COALESCE(up_since, ?) ELSE up_since END,
         noise_pub = COALESCE(?, noise_pub) WHERE id = ?`,
      )
      .bind(ctx.nowS, nextWakeAt ?? null, body.active ? 1 : 0, ctx.nowS, up ? 1 : 0, up ? 1 : 0, up ? 1 : 0, ctx.nowS, up ? 1 : 0, ctx.nowS, noisePub ?? null, row.id),
  );
  await db.batch(statements);
  // A new server takes longer than the runtime lets its creation run past the answer, so its address is
  // often not stored yet: its first report completes it, not the next tick (nobody can connect until then).
  const provider = ctx.cloud;
  if (row.volume_id === null && provider !== null) ctx.defer(async () => adopt(db, row.id, await provider.find(row.id)).catch(() => undefined));

  return json(200, {
    hostId: row.id,
    idleMinutes: row.idle_minutes,
    owner,
    // Each member's permissions and, Cloud 4, the projects of this host it was given (`null`: an
    // owner, every project). The host fills its own access table (`remote_grants`) from these.
    members: await withProjects(db, owner, row, members),
    limitsReached: await reachedLimits(db, owner, ctx.nowS),
    // Bots of the owner's Macs that go on here while those are off (a personal host only).
    ...(owner.kind === "account" ? { covers: await coversFor(db, row.id, ctx.nowS) } : {}),
    // Cloud 4d: a team's host gets the team's policy, signed (null: the team set none; absent on a
    // personal host). The host checks the signature before acting on it.
    ...(owner.kind === "team" ? { policy: await signedPolicyOf(ctx, owner.id) } : {}),
    // The host's agents may use the owner's own Claude subscription (off unless switched on).
    // How many agents its package runs at once (absent: no limit).
    ...(await agentsOf(ctx.env, row.id)),
    subscriptionSignIn: ctx.env.CLOUD_SUBSCRIPTION_SIGNIN === "on",
  });
};

const agentsOf = async (env: Env, hostId: string): Promise<{ agentsAtOnce?: number }> => {
  const p = packagesOn(env) ? await packageOf(env, hostId) : null;
  return p === null ? {} : { agentsAtOnce: termsOf(env, p.size).agents };
};

/**
 * Every project of the host (`null`) goes to an owner (every permission) and to the member who
 * created the host while they may still manage the team's machines: projects are made on a host by
 * its owner, so without this a manager who created (or, before Cloud 4, used) a team host would be
 * shut out of it until an owner granted them its projects one by one.
 */
const withProjects = async (db: D1Database, owner: Owner, host: { id: string; created_by: string }, members: MemberGrant[]) => {
  if (owner.kind === "account") return members.map((m) => ({ ...m, projects: null }));
  const { results } = await db
    .prepare("SELECT account_id, project_id FROM team_grants WHERE team_id = ? AND host_id = ? ORDER BY project_id")
    .bind(owner.id, host.id)
    .all<{ account_id: string; project_id: string }>();
  return members.map((m) => ({
    ...m,
    projects:
      isFullOwner(m.permissions) || (m.accountId === host.created_by && allows(m.permissions, "manage"))
        ? null
        : results.filter((r) => r.account_id === m.accountId).map((r) => r.project_id),
  }));
};

/** Snapshots kept per host: a new one beyond this deletes the oldest (each is billed while kept). */
export const SNAPSHOTS_PER_HOST = 3;

/** A creation cut off this long ago (no volume stored) is finished or undone by the tick. */
export const CREATE_GRACE_S = 5 * 60;

/** Stores what the provider has for a host whose creation was cut off before it could. */
const adopt = async (db: D1Database, id: string, found: Awaited<ReturnType<CloudProvider["find"]>>): Promise<boolean> => {
  if (found.volumeId === null || found.machineId === null) return false;
  await db
    .prepare("UPDATE cloud_hosts SET volume_id = ?, machine_id = ?, public_host = COALESCE(?, public_host) WHERE id = ? AND volume_id IS NULL")
    .bind(found.volumeId, found.machineId, found.publicHost, id)
    .run();
  return true;
};

/**
 * Finishes or undoes what an interrupted run left (the runtime cancels a deferred run when the
 * client goes): a removal is tried again; a host whose creation never stored its volume is matched
 * with what the provider has for its id — adopted only when a server exists (its first boot was
 * given the control token, which nowhere else keeps: the control plane stores its hash), else
 * whatever was half made is deleted and the host is marked not created. A volume without a server
 * is never adopted: no later wake could give a server the token, so the host could never report in.
 */
const reconcile = async (env: Env, provider: CloudProvider, nowS: number): Promise<void> => {
  const db = env.DB;
  const { results: removing } = await db.prepare("SELECT * FROM cloud_hosts WHERE state = 'removing'").all<HostRow>();
  for (const row of removing) await removeRow(env, row, provider, nowS);

  const { results: orphaned } = await db
    .prepare("SELECT * FROM cloud_hosts WHERE volume_id IS NULL AND state IN ('waking', 'running') AND (state = 'running' OR state_at <= ?)")
    .bind(nowS - CREATE_GRACE_S)
    .all<HostRow>();
  for (const row of orphaned) {
    let found: Awaited<ReturnType<CloudProvider["find"]>>;
    try {
      found = await provider.find(row.id);
    } catch {
      continue; // the provider did not answer: next tick
    }
    if (await adopt(db, row.id, found)) continue;
    await provider.destroy(anyRef(row)).catch(() => undefined);
    await setState(db, row.id, "failed", "It was not created (the request was cut off). Remove it and try again.", nowS);
  }
};

/**
 * Stops servers of this deployment whose host no row knows: a wake or update still running when
 * its host was removed can land a server after the removal deleted everything it found. Only
 * servers (the race makes nothing else), only this deployment's (the provider filters by its
 * label), and only after two ticks in a row saw the same orphan: a volume, an address or a
 * snapshot is never touched here.
 */
export const ORPHAN_CONFIRM_S = 60;
const sweepOrphans = async (db: D1Database, provider: CloudProvider, nowS: number): Promise<void> => {
  let ids: string[];
  try {
    ids = await provider.serverHostIds();
  } catch {
    return; // the provider did not answer: next tick
  }
  const orphans: string[] = [];
  for (const id of ids) {
    if ((await db.prepare("SELECT 1 FROM cloud_hosts WHERE id = ?").bind(id).first()) === null) orphans.push(id);
  }
  // Forget what is no longer an orphan (removed meanwhile, or a host again).
  const { results: seen } = await db.prepare("SELECT host_id, first_seen_at FROM cloud_orphans").all<{ host_id: string; first_seen_at: number }>();
  for (const s of seen) if (!orphans.includes(s.host_id)) await db.prepare("DELETE FROM cloud_orphans WHERE host_id = ?").bind(s.host_id).run();
  for (const id of orphans) {
    const first = seen.find((s) => s.host_id === id)?.first_seen_at;
    if (first === undefined || first > nowS - ORPHAN_CONFIRM_S) {
      if (first === undefined) await db.prepare("INSERT OR IGNORE INTO cloud_orphans (host_id, first_seen_at) VALUES (?, ?)").bind(id, nowS).run();
      continue;
    }
    const stopped = await provider
      .stop({ hostId: id, region: "", size: SIZES[DEFAULT_SIZE], machineId: null, volumeId: "", env: {} })
      .then(() => true, () => false);
    if (stopped) await db.prepare("DELETE FROM cloud_orphans WHERE host_id = ?").bind(id).run();
  }
};

/**
 * Puts a running host to sleep near the end of the last hour its package pays, whatever it is doing,
 * and says so by email. Hours that are added by themselves were added before (`tendPackages`).
 */
const sleepUnpaid = async (ctx: Ctx, provider: CloudProvider): Promise<void> => {
  const { env, nowS } = ctx;
  if (!packagesOn(env)) return;
  const { results } = await env.DB.prepare("SELECT * FROM cloud_hosts WHERE state = 'running' AND up_since IS NOT NULL").all<HostRow>();
  for (const row of results) {
    const hourLeft = soldTimeLeft(row, nowS);
    if (hourLeft > SLEEP_BEFORE_UNIT_END_S) continue;
    const why = await heldBack(env, row.id, nowS + hourLeft);
    if (why === null) continue;
    // Kept until it sleeps: a stop the provider refused is tried again at the next tick, not an hour later.
    await env.DB.prepare("UPDATE cloud_hosts SET sleep_requested_at = ? WHERE id = ? AND state = 'running'").bind(nowS, row.id).run();
    await sleepRow(ctx, row, provider);
    const p: PackageRow | null = await packageOf(env, row.id);
    if (p !== null) await notify(env, p, why === "hours" ? "empty" : "ended", nowS);
  }
};

/** A host whose package grew or shrank gets its new server once nothing has happened on it for this long. */
const RESIZE_IDLE_S = 5 * 60;

/** Two cron runs and a shutdown fit in this: the server is gone before the next unit starts. */
const SLEEP_BEFORE_UNIT_END_S = 10 * 60;

/** Seconds left of the hour its owner has paid for (counted from when it came up, so not the server's own). */
const soldTimeLeft = (row: HostRow, nowS: number): number => (row.up_since === null ? 0 : 3600 - ((nowS - row.up_since) % 3600));

/** Seconds left of the unit of server time that is already billed (0 when its start is unknown). */
const paidTimeLeft = (row: HostRow, provider: CloudProvider, nowS: number): number =>
  row.server_started_at === null ? 0 : provider.billedUnitS - ((nowS - row.server_started_at) % provider.billedUnitS);

/**
 * The tick (cron, every 5 minutes): idle hosts go to sleep, sleeping hosts with a schedule due wake,
 * and a wake that never reported in is marked failed (the apps show a retry).
 */
export const cloudTick = async (env: Env, provider: CloudProvider | null, nowS: number, fetchFn: typeof fetch = (input, init) => fetch(input, init)): Promise<void> => {
  if (provider === null) return;
  const db = env.DB;
  const ctx = { env, nowS } as Ctx;
  // Its own trouble never keeps the hosts awake.
  await retryUnbooted(ctx, provider).catch((error: unknown) => console.error("cloud: silent ready servers were not looked for", error));
  await reconcile(env, provider, nowS);
  await sweepOrphans(db, provider, nowS);
  // Only a schedule still ahead (within the grace) keeps an idle host up. One already past is no
  // reason: a host running it reports itself active, and one that went silent or cannot run it
  // (a limit reached) would otherwise run and bill for ever.
  const { results: idle } = await db
    .prepare(
      `SELECT * FROM cloud_hosts WHERE (state IN ('running', 'wake_failed') AND sleep_requested_at IS NOT NULL)
       OR (state = 'running' AND last_active_at + idle_minutes * 60 <= ? AND (wake_at IS NULL OR wake_at <= ? OR wake_at > ?))`,
    )
    .bind(nowS, nowS, nowS + SCHEDULE_GRACE_S)
    .all<HostRow>();
  // Malformed packages must not keep a server up.
  const sold = (() => {
    try {
      return packagesOn(env);
    } catch {
      return false;
    }
  })();
  for (const row of idle) {
    // An idle host stays up while the hour it is in is paid for anyway: whoever comes back meanwhile
    // finds it awake, and it costs nothing more. One a person put to sleep goes at once.
    // An update or a restore moves the server's hour away from the one its owner pays: the first to end counts.
    const left = Math.min(paidTimeLeft(row, provider, nowS), sold && row.up_since !== null ? soldTimeLeft(row, nowS) : Number.POSITIVE_INFINITY);
    if (row.sleep_requested_at === null && left > SLEEP_BEFORE_UNIT_END_S) continue;
    await sleepRow(ctx, row, provider);
  }

  // A schedule wakes a host only when it falls due after the host went to sleep (`state_at`): one
  // that was already due then (a person put it to sleep, or it went idle) does not undo that sleep.
  const { results: due } = await db
    .prepare("SELECT * FROM cloud_hosts WHERE state = 'asleep' AND wake_at IS NOT NULL AND wake_at > state_at AND wake_at <= ?")
    .bind(nowS)
    .all<HostRow>();
  const covered = await coversDue(env, nowS).catch((error: unknown) => (console.error("cloud: bots that are due were not looked for", error), []));
  for (const row of [...due, ...covered.filter((c) => !due.some((d) => d.id === c.id))]) {
    const why = await heldBack(env, row.id, nowS).catch(() => undefined);
    if (why === "hours") {
      const p = await packageOf(env, row.id);
      if (p !== null) await notify(env, p, "skipped", nowS);
    }
    if (why !== null) continue; // Its schedule runs once its package has hours again.
    await wakeRow(ctx, row, provider).catch((error: unknown) => console.error(`cloud: ${row.id} was not woken for its schedule`, error));
  }

  // Another size: a new server on the same disk, between two pieces of work.
  const { results: resized } = await db
    .prepare("SELECT * FROM cloud_hosts WHERE state = 'running' AND server_size IS NOT NULL AND server_size != size AND last_active_at <= ? AND volume_id IS NOT NULL AND (wake_at IS NULL OR wake_at <= ? OR wake_at > ?)")
    .bind(nowS - RESIZE_IDLE_S, nowS, nowS + SCHEDULE_GRACE_S)
    .all<HostRow>();
  for (const row of resized) {
    const img = image(env) ?? row.image;
    await setState(db, row.id, "waking", null, nowS, ", image = ?, updating_at = ?, server_started_at = ?, server_size = size", [img, nowS, nowS]);
    await updateOn(db, row.id, refOf(row)!, img, provider, nowS);
  }

  // An update cut off before its old server was gone.
  const { results: updating } = await db
    .prepare("SELECT * FROM cloud_hosts WHERE state = 'waking' AND updating_at <= ? AND state_at > ?")
    .bind(nowS - UPDATE_RUN_S, nowS - WAKE_TIMEOUT_S)
    .all<HostRow>();
  for (const row of updating) {
    const ref = refOf(row);
    if (ref !== null) await updateOn(db, row.id, ref, row.image, provider, nowS);
  }

  // A wake that never reported in: its server (if one was made) is removed, so a host that cannot
  // boot does not run and bill; the volume is kept and the apps offer a retry.
  const { results: stuck } = await db
    .prepare("SELECT * FROM cloud_hosts WHERE state = 'waking' AND volume_id IS NOT NULL AND state_at <= CASE WHEN restoring_at IS NULL THEN ? ELSE ? END")
    .bind(nowS - WAKE_TIMEOUT_S, nowS - RESTORE_TIMEOUT_S)
    .all<HostRow>();
  for (const row of stuck) {
    // An update whose new server never came up: the host was up until the update began.
    await stoppedHours(env, row.id, row.state_at);
    // Asked whatever the stored server id: a wake cut off after the provider made a server never
    // stored its id, and the provider finds servers by the host's id.
    const ref = refOf(row);
    let kept = row.machine_id;
    if (ref !== null) kept = await provider.stop(ref).then((r) => r.machineId, () => row.machine_id);
    // Never reported in, not even once: its first boot did not finish, and may have died before it
    // wrote the control token to the volume (only that first boot ever had it). No later wake could
    // give a server the token, so it is not offered a retry: it is not created.
    if (row.last_seen_at === null) {
      await setState(db, row.id, "failed", "Its first start did not finish. Remove it and create it again.", nowS, ", machine_id = ?", [kept]);
      continue;
    }
    await setState(db, row.id, "wake_failed", row.restoring_at === null ? "It did not start within 10 minutes." : "Bringing it back from its backup did not finish. Try again.", nowS, ", machine_id = ?, asleep_counted_at = ?, updating_at = NULL", [kept, nowS]);
  }

  // Storage while asleep (or after a failed wake): only the volume is kept, and billed.
  const { results: sleeping } = await db.prepare("SELECT * FROM cloud_hosts WHERE state IN ('asleep', 'wake_failed')").all<HostRow>();
  for (const row of sleeping) await countAsleep(db, row, nowS);
  await countAllHours(env, nowS);
  await tendPackages({ env, fetch: fetchFn, nowS });
  await sleepUnpaid(ctx, provider);
  await tendUnpaid(env, nowS, (row) => removeRow(env, row, provider, nowS));
  // Last: hosts come before servers for hosts to come.
  await tendWarm(env, provider, nowS).catch((error: unknown) => console.error("cloud: the ready servers were not tended", error));
};
