import type { Ctx } from "../context.js";
import type { D1Database, Env } from "../env.js";
import { headers } from "../http.js";
import { randomToken, sha256b64url } from "../jose.js";
import { unauthorized } from "../oidc.js";
import { type BootSpec, cloudInit, HetznerError, sq } from "./hetzner.js";
import { type CloudProvider, isSizeName, type SizeName } from "./provider.js";

/*
 * Ready servers (`CLOUD_WARM`, off by default): made ahead of time and never booted, so a wake skips the
 * slowest step, copying the OS image to a new server. Hetzner assigns an address only to a server that is
 * off, and bills it all the same.
 *
 * A ready server knows one thing: a one-time secret in its boot script. A host claims it here (one
 * UPDATE), the provider gives it the host's address and disk and turns it on, and only then does it
 * run and fetch the host's script with that secret (`bootHost`), which is dead soon after.
 * From then on it is the host's server like any other, deleted when the host sleeps.
 *
 * A row outlives its server, never the other way round: a server no row knows would be billed for ever.
 */

/** All ready servers together: a typing error must not buy a fleet. */
export const WARM_MAX = 5;
/** A server still not made after this long never will be (its run was cut off). */
const MAKE_S = 15 * 60;
/** How long the script may be fetched again after the first time: its answer may be lost on the way. */
const FETCH_AGAIN_S = 2 * 60;

export interface WarmPool {
  /** Gives a ready server to the host, for good; null when there is none. */
  take(host: { hostId: string; region: string; size: SizeName }, osImage: string, boot: BootSpec, firstBoot: boolean): Promise<{ id: string; serverId: string } | null>;
  /** Ends a claim whose server is not used after all. False: that server has its script already, so it runs. */
  giveUp(id: string): Promise<boolean>;
  /** Its server is gone: so is its row. */
  forget(id: string): Promise<void>;
  /** Takes one ready server out of the pool to be deleted now (the tick clears its row); null when there is none. */
  spare(): Promise<string | null>;
}

/** `CLOUD_WARM` (`hel1/standard:1,hel1/large:1`): how many per `region/size`. Unset or malformed: none. */
export const warmWanted = (env: Env): Map<string, number> => {
  const wanted = new Map<string, number>();
  const value = env.CLOUD_WARM?.trim() ?? "";
  if (value === "") return wanted;
  let total = 0;
  for (const part of value.split(",")) {
    const [, region, size, count] = /^([a-z0-9-]+)\/([a-z]+):(\d{1,2})$/.exec(part.trim()) ?? [];
    const key = `${region}/${size}`;
    total += Number(count);
    if (region === undefined || !isSizeName(size) || wanted.has(key) || !(total <= WARM_MAX)) {
      console.error(`cloud: CLOUD_WARM is malformed or above ${WARM_MAX} servers: none are kept ready`);
      return new Map();
    }
    if (Number(count) > 0) wanted.set(key, Number(count));
  }
  return wanted;
};

/** Back out of its host's hands, to be deleted: its secret is worth nothing. False: it was fetched, or is given up already. */
export const giveUpWarm = async (db: D1Database, id: string, nowS: number): Promise<boolean> =>
  (await db.prepare("UPDATE cloud_warm SET host_id = NULL, retired_at = ? WHERE id = ? AND host_id IS NOT NULL AND fetched_at IS NULL").bind(nowS, id).run()).meta.changes === 1;
/** A claim given up whose server could not be deleted yet: the host's again, with a secret nobody has. */
export const claimAgain = async (db: D1Database, id: string, hostId: string): Promise<void> =>
  void (await db.prepare("UPDATE cloud_warm SET host_id = ?, retired_at = NULL, secret_hash = ? WHERE id = ? AND host_id IS NULL").bind(hostId, await sha256b64url(randomToken(32)), id).run());
export const forgetWarm = async (db: D1Database, id: string): Promise<void> => void (await db.prepare("DELETE FROM cloud_warm WHERE id = ?").bind(id).run());

export const warmPool = (env: Env, nowS: () => number = () => Math.floor(Date.now() / 1000)): WarmPool => ({
  take: async ({ hostId, region, size }, osImage, boot, firstBoot) => {
    if (warmWanted(env).size === 0) return null;
    // Its last one, fetched and long its own.
    await env.DB.prepare("DELETE FROM cloud_warm WHERE host_id = ? AND fetched_at IS NOT NULL").bind(hostId).run();
    const row = await env.DB.prepare(
      `UPDATE cloud_warm SET host_id = ?, claimed_at = ?, boot = ?, first_boot = ? WHERE host_id IS NULL AND id =
       (SELECT id FROM cloud_warm WHERE region = ? AND size = ? AND os_image = ? AND server_id IS NOT NULL AND host_id IS NULL AND retired_at IS NULL ORDER BY made_at LIMIT 1)
       RETURNING id, server_id`,
    )
      .bind(hostId, nowS(), JSON.stringify(boot), firstBoot ? 1 : 0, region, size, osImage)
      .first<{ id: string; server_id: string }>();
    return row === null ? null : { id: row.id, serverId: row.server_id };
  },
  giveUp: (id) => giveUpWarm(env.DB, id, nowS()),
  forget: (id) => forgetWarm(env.DB, id),
  spare: async () => {
    const row = await env.DB.prepare(
      `UPDATE cloud_warm SET retired_at = ? WHERE host_id IS NULL AND id =
       (SELECT id FROM cloud_warm WHERE server_id IS NOT NULL AND host_id IS NULL AND retired_at IS NULL LIMIT 1) RETURNING server_id`,
    )
      .bind(nowS())
      .first<{ server_id: string }>();
    return row?.server_id ?? null;
  },
});

/**
 * All a ready server is made with. The script it fetches may hold the host's control token: only in
 * memory (/run), readable by root, and gone once it ran.
 */
export const warmBoot = (secret: string, authUrl: string): string =>
  [
    "#!/bin/bash",
    "# Aftermath cloud host, made ahead of time: fetches the script of the host it was given to.",
    "set -euo pipefail",
    "systemctl disable --now ssh.socket ssh.service >/dev/null 2>&1 || true",
    "F=/run/aftermath-boot",
    `trap 'rm -f "$F"' EXIT`,
    `( umask 077; curl -4 -fsS --retry 8 --retry-all-errors --retry-delay 1 -m 10 -X POST -H ${sq(`authorization: Bearer ${secret}`)} -o "$F" ${sq(`${authUrl}/cloud/host/boot`)} )`,
    'bash "$F"',
    "",
  ].join("\n");

/**
 * `POST /cloud/host/boot` (a ready server, with its one-time secret): its host's boot script. Refused
 * until it was given to a host, once that host no longer waits for it, and two minutes after the first
 * time. A host's first boot gets its control token, made here and now: until then nothing stored could
 * give it away. Asked again (the answer was lost on the way), it gets a new one.
 */
export const bootHost = async (ctx: Ctx): Promise<Response> => {
  const match = /^Bearer ([A-Za-z0-9_-]{40,100})$/.exec(ctx.request.headers.get("authorization") ?? "");
  if (match === null) return unauthorized();
  const db = ctx.env.DB;
  const row = await db
    .prepare("SELECT id, host_id, boot, first_boot FROM cloud_warm WHERE secret_hash = ? AND host_id IS NOT NULL AND (fetched_at IS NULL OR fetched_at > ?)")
    .bind(await sha256b64url(match[1]!), ctx.nowS - FETCH_AGAIN_S)
    .first<{ id: string; host_id: string; boot: string; first_boot: number }>();
  if (row === null) return unauthorized();
  const token = row.first_boot === 1 ? randomToken(32) : null;
  // Together: given up meanwhile, it gets no script and leaves the token as it was.
  const done = await db.batch([
    ...(token === null
      ? []
      : [
          db
            .prepare("UPDATE cloud_hosts SET control_hash = ? WHERE id = ? AND state = 'waking' AND EXISTS (SELECT 1 FROM cloud_warm WHERE id = ? AND host_id = ?)")
            .bind(await sha256b64url(token), row.host_id, row.id, row.host_id),
        ]),
    db
      .prepare("UPDATE cloud_warm SET fetched_at = COALESCE(fetched_at, ?) WHERE id = ? AND host_id = ? AND EXISTS (SELECT 1 FROM cloud_hosts WHERE id = ? AND state = 'waking')")
      .bind(ctx.nowS, row.id, row.host_id, row.host_id),
  ]);
  if (done.at(-1)!.meta.changes !== 1) return unauthorized();
  const script = cloudInit({ ...(JSON.parse(row.boot) as BootSpec), ...(token === null ? {} : { secret: { AFTERMATH_CONTROL_TOKEN: token } }) });
  return new Response(script, { headers: headers({ "content-type": "text/plain; charset=utf-8" }) });
};

interface WarmRow {
  id: string;
  region: string;
  size: string;
  os_image: string;
  made_at: number;
  server_id: string | null;
  retired_at: number | null;
}

/** The tick's part: deletes ready servers that are surplus, broken or on an old OS image, and makes the missing ones. */
export const tendWarm = async (env: Env, provider: CloudProvider, nowS: number): Promise<void> => {
  const warm = provider.warm;
  if (warm === undefined) return;
  const db = env.DB;
  const authUrl = env.AUTH_URL?.trim();
  await db.prepare("DELETE FROM cloud_warm WHERE fetched_at <= ?").bind(nowS - FETCH_AGAIN_S).run();
  let wanted = warmWanted(env);
  if (!authUrl || [...wanted.keys()].some((key) => !provider.regions.includes(key.split("/")[0]!))) {
    if (wanted.size > 0) console.error("cloud: CLOUD_WARM needs AUTH_URL and regions this deployment has: none are kept ready");
    wanted = new Map();
  }
  const { results: rows } = await db.prepare("SELECT * FROM cloud_warm WHERE host_id IS NULL ORDER BY made_at").all<WarmRow>();
  if (wanted.size === 0 && rows.length === 0) return;

  const servers = await warm.list();
  // One no row knows can never be given to a host: its row went first, or was lost.
  for (const s of servers) {
    if ((await db.prepare("SELECT 1 FROM cloud_warm WHERE id = ?").bind(s.id).first()) === null) await warm.drop(s.id, null);
  }
  const kept = new Map<string, number>();
  for (const row of rows) {
    const key = `${row.region}/${row.size}`;
    const have = kept.get(key) ?? 0;
    // One that is on has booted already, for nobody (Hetzner turns servers on after a migration): it will not run its script again.
    const sound = row.server_id === null ? row.made_at > nowS - MAKE_S : servers.some((s) => s.id === row.id && s.off);
    if (row.retired_at === null && sound && row.os_image === warm.osImage && have < (wanted.get(key) ?? 0)) {
      kept.set(key, have + 1);
      continue;
    }
    // Out of the pool first: a host that took it meanwhile keeps it.
    const out = await db.prepare("UPDATE cloud_warm SET retired_at = ? WHERE id = ? AND host_id IS NULL").bind(nowS, row.id).run();
    if (out.meta.changes !== 1) continue;
    // One that cannot be deleted now keeps its row, and is tried again; the others are not held up by it.
    try {
      await warm.drop(row.id, row.server_id);
      await forgetWarm(db, row.id);
    } catch (error) {
      console.error("cloud: a ready server was not deleted", row.id, error instanceof Error ? error.message : "");
    }
  }

  for (const [key, count] of wanted) {
    const [region, size] = key.split("/") as [string, SizeName];
    for (let n = kept.get(key) ?? 0; n < count; n++) {
      const id = [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("");
      const secret = randomToken(32);
      // Counted again as it is stored: two ticks at once make no more than wanted.
      const stored = await db
        .prepare(
          `INSERT INTO cloud_warm (id, secret_hash, region, size, os_image, made_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6
           WHERE (SELECT COUNT(*) FROM cloud_warm WHERE region = ?3 AND size = ?4 AND host_id IS NULL AND retired_at IS NULL) < ?7`,
        )
        .bind(id, await sha256b64url(secret), region, size, warm.osImage, nowS, count)
        .run();
      if (stored.meta.changes !== 1) break;
      try {
        const serverId = await warm.make({ id, region, size, userData: warmBoot(secret, authUrl!) });
        await db.prepare("UPDATE cloud_warm SET server_id = ? WHERE id = ?").bind(serverId, id).run();
      } catch (error) {
        console.error("cloud: no ready server was made", error instanceof Error ? error.message : "");
        // Should this fail too, the row stays and a later tick deletes both.
        await warm.drop(id, null);
        await forgetWarm(db, id);
        // The account is full: what room there is belongs to hosts.
        if (error instanceof HetznerError && error.code === "resource_limit_exceeded") return;
        break;
      }
    }
  }
};
