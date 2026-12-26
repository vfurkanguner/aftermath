import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GUEST_LINK_DEFAULT_HOURS, GUEST_LINK_MAX_HOURS, GUEST_TAGS, NotFound, REMOTE_ACCESS } from "@aftermath/contracts";
import { Effect, Exit } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import { guardGuest } from "./access-guard.js";
import type { GuestCaller } from "./caller.js";
import {
  bindLink,
  claimDecision,
  clampHours,
  createLink,
  decideHeld,
  type GuestLinkRow,
  guestLines,
  hashSecret,
  heldOfThread,
  insertHeld,
  linkByToken,
  proposeProblem,
  revokeLink,
} from "./guest-links.js";

/*
 * Cloud 4c, guest links: the guest class in the access guard (every RPC tag), expiry and the
 * one-browser binding.
 */

const guest = (alive: () => boolean): GuestCaller => ({ linkId: "l1", threadId: "t1", alive: Effect.sync(alive) });

const callAs = (g: GuestCaller, tag: string) => {
  let ran = false;
  const handler = Effect.sync(() => {
    ran = true;
    return "ok" as const;
  });
  const exit = Effect.runSyncExit(guardGuest(g, tag, handler));
  return { exit, ran: () => ran };
};

describe("the guest class in the access guard", () => {
  const tags = Object.keys(REMOTE_ACCESS);

  test("the guest pair is in the table and closed to every paired device", () => {
    for (const tag of GUEST_TAGS) expect(REMOTE_ACCESS[tag as keyof typeof REMOTE_ACCESS]).toEqual({ kind: "host-only" });
    expect([...GUEST_TAGS].sort()).toEqual(["GuestProposeMessage", "GuestReadChat"]);
  });

  test.each(tags)("%s: a live guest is admitted only to the guest pair", (tag) => {
    const { exit, ran } = callAs(
      guest(() => true),
      tag,
    );
    if (GUEST_TAGS.has(tag)) {
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(ran()).toBe(true);
    } else {
      expect(exit).toEqual(Exit.fail(new NotFound({ what: "rpc", id: tag })));
      expect(ran()).toBe(false);
    }
  });

  test("GetDiff, files, approvals, terminals, other chats and the board are refused", () => {
    for (const tag of ["GetDiff", "GetDiffSummary", "SubscribeThread", "SendMessage", "RespondToApproval", "AttachTerminal", "WatchBoard", "WatchWorkspace", "GrantMedia", "PreviewAttachment", "EditorReadFile", "SendGuestMessage", "CreateGuestLink"]) {
      const { exit, ran } = callAs(
        guest(() => true),
        tag,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(ran()).toBe(false);
    }
  });

  test("an ended link (expired, revoked or another browser) is refused even the guest pair", () => {
    for (const tag of GUEST_TAGS) {
      const { exit, ran } = callAs(
        guest(() => false),
        tag,
      );
      expect(exit).toEqual(Exit.fail(new NotFound({ what: "rpc", id: tag })));
      expect(ran()).toBe(false);
    }
  });

  test("a link that ends while the call runs: its result never leaves", () => {
    let alive = true;
    const g = guest(() => alive);
    const handler = Effect.sync(() => {
      alive = false;
      return "secret";
    });
    const exit = Effect.runSyncExit(guardGuest(g, "GuestReadChat", handler));
    expect(exit).toEqual(Exit.fail(new NotFound({ what: "rpc", id: "GuestReadChat" })));
  });
});

const row = (over: Partial<GuestLinkRow> = {}): GuestLinkRow => ({
  id: "l1",
  thread_id: "t1",
  token_hash: "x",
  browser_hash: null,
  created_at: 0,
  expires_at: 1000,
  revoked_at: null,
  ...over,
});

describe("expiry and the one-browser binding", () => {
  test("the first browser binds; the same browser again is admitted; any other is refused", () => {
    expect(claimDecision(undefined, 0, undefined)).toBe("missing");
    expect(claimDecision(row(), 10, undefined)).toBe("bind");
    const bound = row({ browser_hash: hashSecret("browser-a") });
    expect(claimDecision(bound, 10, "browser-a")).toBe("same-browser");
    expect(claimDecision(bound, 10, "browser-b")).toBe("other-browser");
    expect(claimDecision(bound, 10, undefined)).toBe("other-browser");
  });

  test("a link ends at its expiry and when revoked, bound or not", () => {
    expect(claimDecision(row(), 999, undefined)).toBe("bind");
    expect(claimDecision(row(), 1000, undefined)).toBe("ended");
    expect(claimDecision(row({ browser_hash: hashSecret("a") }), 1000, "a")).toBe("ended");
    expect(claimDecision(row({ revoked_at: 5 }), 10, undefined)).toBe("ended");
  });

  test("the owner picks the lifetime: 24 h by default, at most the maximum", () => {
    expect(clampHours(undefined)).toBe(GUEST_LINK_DEFAULT_HOURS);
    expect(clampHours(0)).toBe(GUEST_LINK_DEFAULT_HOURS);
    expect(clampHours(Number.NaN)).toBe(GUEST_LINK_DEFAULT_HOURS);
    expect(clampHours(1)).toBe(1);
    expect(clampHours(100_000)).toBe(GUEST_LINK_MAX_HOURS);
  });

  test("a proposal must have text, fit, and not pile up", () => {
    expect(proposeProblem("  ", 0)).toBe("empty");
    expect(proposeProblem("x".repeat(9000), 0)).toBe("too-long");
    expect(proposeProblem("hi", 20)).toBe("too-many");
    expect(proposeProblem("hi", 0)).toBeNull();
  });
});

describe("what a guest reads", () => {
  test("the people's messages and the agent's main text only", () => {
    const lines = guestLines([
      { type: "user-message", turn_id: "a", body: JSON.stringify({ type: "user-message", text: "fix it", attachments: [{ id: "x" }] }) },
      { type: "text-delta", turn_id: "a", body: JSON.stringify({ type: "text-delta", partId: "p", text: "On " }) },
      { type: "text-delta", turn_id: "a", body: JSON.stringify({ type: "text-delta", partId: "p", text: "it." }) },
      { type: "text-delta", turn_id: "a", body: JSON.stringify({ type: "text-delta", partId: "s", text: "subagent", parentToolCallId: "c" }) },
      { type: "tool-call", turn_id: "a", body: JSON.stringify({ type: "tool-call", text: "rm -rf" }) },
      { type: "text-delta", turn_id: "a", body: "not json" },
    ]);
    expect(lines).toEqual([
      { role: "user", text: "fix it" },
      { role: "assistant", text: "On it." },
    ]);
  });

  test("what the agent says after a step is a paragraph of its own", () => {
    const delta = (partId: string, text: string, turn_id = "a") => ({ type: "text-delta", turn_id, body: JSON.stringify({ type: "text-delta", partId, text }) });
    expect(guestLines([delta("p1", "Looking "), delta("p1", "now."), delta("p2", "**Whisper:** yes"), delta("p1", "Next.", "b")])).toEqual([
      { role: "assistant", text: "Looking now.\n\n**Whisper:** yes" },
      { role: "assistant", text: "Next." },
    ]);
  });
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const withDb = <A>(body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "guest-links-"));
  dirs.push(dir);
  return Effect.runPromise(body.pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie) as Effect.Effect<A>);
};

const seedThread = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`INSERT INTO projects (id, name, path, created_at) VALUES ('p1', 'p1', '/tmp/p1', '2026-01-01T00:00:00Z')`);
  yield* sql.unsafe(
    `INSERT INTO threads (id, project_id, title, agent, model, permission_mode, created_at, updated_at) VALUES ('t1', 'p1', 'Chat', 'claude', 'm', 'default', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
  );
});

describe("the store", () => {
  test("a link binds to one browser only, even when two open it at once", async () => {
    await withDb(
      Effect.gen(function* () {
        yield* seedThread;
        const { link, token } = yield* createLink("t1", undefined, 1_000);
        expect(link.expiresAt).toBe(1_000 + GUEST_LINK_DEFAULT_HOURS * 3600_000);
        expect(link.bound).toBe(false);
        expect(yield* bindLink(link.id, "browser-a")).toBe(true);
        expect(yield* bindLink(link.id, "browser-b")).toBe(false);
        const stored = yield* linkByToken(token);
        expect(claimDecision(stored, 2_000, "browser-a")).toBe("same-browser");
        expect(claimDecision(stored, 2_000, "browser-b")).toBe("other-browser");
        expect(yield* linkByToken("not-a-token")).toBeUndefined();
        // The token is kept only as a hash.
        expect(stored?.token_hash).toBe(hashSecret(token));
        expect(yield* revokeLink(link.id, 3_000)).toBe(true);
        expect(claimDecision(yield* linkByToken(token), 3_001, "browser-a")).toBe("ended");
      }),
    );
  });

  test("a guest's message waits until the owner decides; it is decided once", async () => {
    await withDb(
      Effect.gen(function* () {
        yield* seedThread;
        const { link } = yield* createLink("t1", 1, 0);
        const held = yield* insertHeld(link.id, "t1", "please add tests", 5);
        expect((yield* heldOfThread("t1")).map((m) => m.text)).toEqual(["please add tests"]);
        expect((yield* decideHeld(held.id, "dismissed"))?.state).toBe("dismissed");
        expect(yield* decideHeld(held.id, "sent")).toBeUndefined();
        expect(yield* heldOfThread("t1")).toEqual([]);
      }),
    );
  });
});
