import type { Ctx } from "../context.js";
import type { D1Database, Env } from "../env.js";
import { json } from "../http.js";
import { randomToken, sha256b64url } from "../jose.js";
import { bearer, unauthorized } from "../oidc.js";
import { allows, badRequest, forbidden, membersOf, ownerFor, readBody, roleIn, validName, type Action, type Owner, type Role } from "./access.js";
import { dayOf } from "./periods.js";
import { DEFAULT_SIZE, ProviderError, SIZES, type CloudProvider, type HostRef } from "./provider.js";
import { reachedLimits } from "./usage.js";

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
  created_by: string;
  created_at: number;
}

export const DEFAULT_IDLE_MINUTES = 30;
export const IDLE_MINUTES_MIN = 5;
export const IDLE_MINUTES_MAX = 24 * 60;
/** A waking host that has not reported in this long failed to wake. */
export const WAKE_TIMEOUT_S = 10 * 60;
/** A host with a schedule due within this long is not put to sleep. */
export const SCHEDULE_GRACE_S = 10 * 60;
/** Heartbeats are about a minute apart; a longer gap counts at most this much host time. */
export const HEARTBEAT_GAP_MAX_S = 5 * 60;
export const HOSTS_PER_OWNER = 3;
const HOST_PATH = /^\/cloud\/hosts\/([A-Za-z0-9_-]{8,64})(?:\/(wake|sleep|snapshot|update))?$/;

const image = (env: Env): string | null => (env.CLOUD_IMAGE?.trim() ? env.CLOUD_IMAGE.trim() : null);

const notSetUp = (): Response => json(503, { error: "cloud_not_set_up", error_description: "Cloud hosts are not set up on this server." });

const providerMessage = (error: unknown): string =>
  error instanceof ProviderError && error.message !== "" ? error.message.slice(0, 200) : "The cloud provider did not answer.";

export const view = (row: HostRow, env: Env, role: Role) => ({
  hostId: row.id,
  owner: { kind: row.owner_kind, id: row.owner_id },
  role,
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
    : { hostId: row.id, region: row.region, size: SIZES[row.size] ?? SIZES[DEFAULT_SIZE]!, machineId: row.machine_id, volumeId: row.volume_id, env: hostEnv(row.id, row.auth_url) };

const hostById = (db: D1Database, id: string) => db.prepare("SELECT * FROM cloud_hosts WHERE id = ?").bind(id).first<HostRow>();

/** `GET /cloud/hosts`: the caller's own hosts and their teams' hosts, each with the limits reached. */
export const listHosts = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const { results } = await ctx.env.DB.prepare(
    `SELECT h.*, CASE WHEN h.owner_kind = 'account' THEN 'owner' ELSE m.role END AS role FROM cloud_hosts h
     LEFT JOIN team_members m ON h.owner_kind = 'team' AND m.team_id = h.owner_id AND m.account_id = ?
     WHERE (h.owner_kind = 'account' AND h.owner_id = ?) OR m.account_id IS NOT NULL ORDER BY h.created_at`,
  )
    .bind(who.sub, who.sub)
    .all<HostRow & { role: Role }>();
  const hosts = await Promise.all(
    results.map(async (row) => ({ ...view(row, ctx.env, row.role), limitsReached: await reachedLimits(ctx.env.DB, { kind: row.owner_kind, id: row.owner_id }, ctx.nowS) })),
  );
  return json(200, { hosts, cloud: { setUp: ctx.cloud !== null && image(ctx.env) !== null, regions: ctx.cloud?.regions ?? [] } });
};

/** `POST /cloud/hosts` `{ name, teamId?, region? }`: creates a host for the caller or their team. */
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
  if (!allows(await roleIn(db, who.sub, owner), "manage")) return forbidden("only the team's owners and admins create its hosts");
  const region = body.region === undefined ? provider.regions[0] : body.region;
  if (typeof region !== "string" || !provider.regions.includes(region)) return badRequest(`region is one of: ${provider.regions.join(", ")}`);
  const count = await db.prepare("SELECT COUNT(*) AS n FROM cloud_hosts WHERE owner_kind = ? AND owner_id = ?").bind(owner.kind, owner.id).first<{ n: number }>();
  if ((count?.n ?? 0) >= HOSTS_PER_OWNER) return json(409, { error: "too_many_hosts", error_description: `At most ${HOSTS_PER_OWNER} cloud hosts.` });

  const id = `c-${randomToken(12)}`;
  const controlToken = randomToken(32);
  const name = (body.name as string).trim();
  const idle = Number(ctx.env.CLOUD_IDLE_MINUTES ?? DEFAULT_IDLE_MINUTES);
  const idleMinutes = Number.isInteger(idle) && idle >= IDLE_MINUTES_MIN && idle <= IDLE_MINUTES_MAX ? idle : DEFAULT_IDLE_MINUTES;
  await db
    .prepare(
      `INSERT INTO cloud_hosts (id, owner_kind, owner_id, name, region, size, state, state_at, image, idle_minutes, last_active_at, control_hash, auth_url, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'waking', ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, owner.kind, owner.id, name, region, DEFAULT_SIZE, ctx.nowS, img, idleMinutes, ctx.nowS, await sha256b64url(controlToken), ctx.issuer, who.sub, ctx.nowS)
    .run();
  try {
    const made = await provider.create({
      hostId: id,
      region,
      size: SIZES[DEFAULT_SIZE]!,
      image: img,
      env: hostEnv(id, ctx.issuer),
      secret: { AFTERMATH_CONTROL_TOKEN: controlToken },
    });
    await setState(db, id, "waking", null, ctx.nowS, ", machine_id = ?, volume_id = ?, public_host = ?", [made.machineId, made.volumeId, made.publicHost]);
  } catch (error) {
    await setState(db, id, "failed", providerMessage(error), ctx.nowS);
  }
  return json(201, { host: view((await hostById(db, id))!, ctx.env, "owner") });
};

/** The host at `id` when the caller may do `action` with it: the row and their role, or a response. */
const authorized = async (ctx: Ctx, id: string, action: Action): Promise<{ row: HostRow; role: Role } | Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const row = await hostById(ctx.env.DB, id);
  const role = row === null ? null : await roleIn(ctx.env.DB, who.sub, { kind: row.owner_kind, id: row.owner_id });
  if (row === null || role === null) return json(404, { error: "not_found" });
  if (!allows(role, action)) return forbidden(action === "manage" ? "only the team's owners and admins can do this" : "viewers cannot do this");
  return { row, role };
};

/**
 * Wakes a sleeping (or failed-to-wake) host on the current image: the provider makes a server on
 * its volume (at Hetzner a new one: about a minute). Its storage-only time is counted up to now.
 */
const wakeRow = async (ctx: Ctx, row: HostRow, provider: CloudProvider): Promise<void> => {
  const db = ctx.env.DB;
  const ref = refOf(row);
  if (ref === null) return;
  const img = image(ctx.env) ?? row.image;
  await countAsleep(db, row, ctx.nowS);
  await setState(db, row.id, "waking", null, ctx.nowS, ", last_active_at = ?, asleep_counted_at = NULL", [ctx.nowS]);
  try {
    const woken = await provider.start(ref, img);
    await db.prepare("UPDATE cloud_hosts SET machine_id = ?, public_host = ?, image = ? WHERE id = ?").bind(woken.machineId, woken.publicHost, img, row.id).run();
  } catch (error) {
    await setState(db, row.id, "wake_failed", providerMessage(error), ctx.nowS);
  }
};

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
  await setState(ctx.env.DB, row.id, "asleep", null, ctx.nowS, ", machine_id = ?, asleep_counted_at = ?", [kept, ctx.nowS]);
  return true;
};

/** Asleep time is storage only (the volume); counted per UTC day, at most a tick's worth at once. */
export const ASLEEP_GAP_MAX_S = 15 * 60;
const countAsleep = async (db: D1Database, row: HostRow, nowS: number): Promise<void> => {
  if (row.state !== "asleep" && row.state !== "wake_failed") return;
  const from = row.asleep_counted_at ?? row.state_at;
  const seconds = Math.max(0, Math.min(nowS - from, ASLEEP_GAP_MAX_S));
  if (seconds === 0) return;
  const disk = (SIZES[row.size] ?? SIZES[DEFAULT_SIZE]!).diskGb;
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
  const reply = async (role: Role, status = 200) => json(status, { host: view((await hostById(db, id))!, ctx.env, role) });

  if (verb === undefined && method === "GET") {
    const auth = await authorized(ctx, id, "view");
    return auth instanceof Response ? auth : reply(auth.role);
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
    return reply(auth.role);
  }
  if (verb === undefined && method === "DELETE") {
    const auth = await authorized(ctx, id, "manage");
    if (auth instanceof Response) return auth;
    if (provider === null) return notSetUp();
    await setState(db, id, "removing", null, ctx.nowS);
    // A host whose creation never got a volume may still have half-made resources there: the
    // provider's destroy finds them by the host id.
    const ref = refOf(auth.row) ?? { hostId: id, region: auth.row.region, size: SIZES[auth.row.size] ?? SIZES[DEFAULT_SIZE]!, machineId: auth.row.machine_id, volumeId: "", env: {} };
    {
      try {
        await provider.destroy(ref);
      } catch (error) {
        await setState(db, id, "removing", `Not removed yet: ${providerMessage(error)} Try again.`, ctx.nowS);
        return reply(auth.role, 502);
      }
    }
    await db.batch([db.prepare("DELETE FROM cloud_snapshots WHERE host_id = ?").bind(id), db.prepare("DELETE FROM cloud_hosts WHERE id = ?").bind(id)]);
    return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  }
  if (verb === undefined || method !== "POST") return null;

  if (provider === null) return notSetUp();
  if (verb === "wake") {
    const auth = await authorized(ctx, id, "use");
    if (auth instanceof Response) return auth;
    if (auth.row.state === "asleep" || auth.row.state === "wake_failed") await wakeRow(ctx, auth.row, provider);
    else if (auth.row.state === "running") await db.prepare("UPDATE cloud_hosts SET last_active_at = ? WHERE id = ?").bind(ctx.nowS, id).run();
    return reply(auth.role);
  }
  if (verb === "sleep") {
    const auth = await authorized(ctx, id, "use");
    if (auth instanceof Response) return auth;
    if (auth.row.state === "running" || auth.row.state === "wake_failed") await sleepRow(ctx, auth.row, provider);
    return reply(auth.role);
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
    const { results } = await db.prepare("SELECT id, created_at FROM cloud_snapshots WHERE host_id = ? ORDER BY created_at DESC").bind(id).all<{ id: string; created_at: number }>();
    return json(200, { snapshots: results.map((s) => ({ id: s.id, createdAt: s.created_at })) });
  }
  // update: a running host restarts on the current image now; a sleeping one gets it when it wakes.
  const img = image(ctx.env);
  if (img === null) return notSetUp();
  const ref = refOf(row);
  if (row.state === "running" && ref !== null && img !== row.image) {
    let woken;
    try {
      woken = await provider.update(ref, img);
    } catch (error) {
      return json(502, { error: "provider_error", error_description: providerMessage(error) });
    }
    await setState(db, id, "waking", null, ctx.nowS, ", image = ?, machine_id = ?, public_host = ?", [img, woken.machineId, woken.publicHost]);
  }
  return reply(auth.role);
};

/* ---- The host's own channel: health and usage, with its control token. ---- */

const MODEL = /^[A-Za-z0-9._:@/-]{1,100}$/;
const SPEND_MAX = 200;
const SPEND_USD_MAX = 10_000;

/**
 * `POST /cloud/host/heartbeat` (the host, about once a minute, `Authorization: Bearer <control
 * token>`): `{ active, nextWakeAt?, seq?, spend?: [{ accountId, model, usd }] }`. `seq` grows with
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
  const spend = body.spend ?? [];
  if (!Array.isArray(spend) || spend.length > SPEND_MAX) return badRequest(`spend is a list (up to ${SPEND_MAX})`);
  const seq = body.seq;
  if (spend.length > 0 && (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= 0)) return badRequest("seq (a positive integer that grows with every report) is required with spend");
  const owner: Owner = { kind: row.owner_kind, id: row.owner_id };
  const members = await membersOf(db, owner);
  const memberIds = new Set(members.map((m) => m.accountId));
  for (const s of spend as unknown[]) {
    const e = s as { accountId?: unknown; model?: unknown; usd?: unknown };
    if (typeof e !== "object" || e === null || typeof e.accountId !== "string" || !memberIds.has(e.accountId)) return badRequest("spend.accountId must be one of the host's accounts");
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
    if (micro === 0) continue;
    statements.push(
      db
        .prepare(
          `INSERT INTO cloud_spend (owner_kind, owner_id, host_id, account_id, model, day, micro_usd)
           SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM cloud_hosts WHERE id = ? AND spend_seq < ?)
           ON CONFLICT (host_id, account_id, model, day) DO UPDATE SET micro_usd = micro_usd + excluded.micro_usd`,
        )
        .bind(owner.kind, owner.id, row.id, s.accountId, s.model, day, micro, row.id, seq),
    );
  }
  if (spend.length > 0) statements.push(db.prepare("UPDATE cloud_hosts SET spend_seq = ? WHERE id = ? AND spend_seq < ?").bind(seq, row.id, seq));
  // A heartbeat means the host is up: waking (or asleep, if it was started at the provider) → running.
  const up = row.state === "running" || row.state === "waking" || row.state === "asleep" || row.state === "wake_failed";
  statements.push(
    db
      .prepare(
        `UPDATE cloud_hosts SET last_seen_at = ?, wake_at = ?, last_active_at = CASE WHEN ? THEN ? ELSE last_active_at END,
         state = CASE WHEN ? THEN 'running' ELSE state END, state_detail = CASE WHEN ? AND state != 'running' THEN NULL ELSE state_detail END,
         state_at = CASE WHEN ? AND state != 'running' THEN ? ELSE state_at END WHERE id = ?`,
      )
      .bind(ctx.nowS, nextWakeAt ?? null, body.active ? 1 : 0, ctx.nowS, up ? 1 : 0, up ? 1 : 0, up ? 1 : 0, ctx.nowS, row.id),
  );
  await db.batch(statements);

  return json(200, {
    hostId: row.id,
    idleMinutes: row.idle_minutes,
    owner,
    members,
    limitsReached: await reachedLimits(db, owner, ctx.nowS),
  });
};

/**
 * The tick (cron, every 5 minutes): idle hosts go to sleep, sleeping hosts with a schedule due wake,
 * and a wake that never reported in is marked failed (the apps show a retry).
 */
export const cloudTick = async (env: Env, provider: CloudProvider | null, nowS: number): Promise<void> => {
  if (provider === null) return;
  const db = env.DB;
  const ctx = { env, nowS } as Ctx;
  // Only a schedule still ahead (within the grace) keeps an idle host up. One already past is no
  // reason: a host running it reports itself active, and one that went silent or cannot run it
  // (a limit reached) would otherwise run and bill for ever.
  const { results: idle } = await db
    .prepare(
      `SELECT * FROM cloud_hosts WHERE state = 'running' AND last_active_at + idle_minutes * 60 <= ?
       AND (wake_at IS NULL OR wake_at <= ? OR wake_at > ?)`,
    )
    .bind(nowS, nowS, nowS + SCHEDULE_GRACE_S)
    .all<HostRow>();
  for (const row of idle) await sleepRow(ctx, row, provider);

  // A schedule wakes a host only when it falls due after the host went to sleep (`state_at`): one
  // that was already due then (a person put it to sleep, or it went idle) does not undo that sleep.
  const { results: due } = await db
    .prepare("SELECT * FROM cloud_hosts WHERE state = 'asleep' AND wake_at IS NOT NULL AND wake_at > state_at AND wake_at <= ?")
    .bind(nowS)
    .all<HostRow>();
  for (const row of due) await wakeRow(ctx, row, provider);

  // A wake that never reported in: its server (if one was made) is removed, so a host that cannot
  // boot does not run and bill; the volume is kept and the apps offer a retry.
  const { results: stuck } = await db
    .prepare("SELECT * FROM cloud_hosts WHERE state = 'waking' AND volume_id IS NOT NULL AND state_at <= ?")
    .bind(nowS - WAKE_TIMEOUT_S)
    .all<HostRow>();
  for (const row of stuck) {
    const ref = refOf(row);
    let kept = row.machine_id;
    if (ref !== null && row.machine_id !== null) kept = await provider.stop(ref).then((r) => r.machineId, () => row.machine_id);
    await setState(db, row.id, "wake_failed", "It did not start within 10 minutes.", nowS, ", machine_id = ?, asleep_counted_at = ?", [kept, nowS]);
  }

  // Storage while asleep (or after a failed wake): only the volume is kept, and billed.
  const { results: sleeping } = await db.prepare("SELECT * FROM cloud_hosts WHERE state IN ('asleep', 'wake_failed')").all<HostRow>();
  for (const row of sleeping) await countAsleep(db, row, nowS);
};
