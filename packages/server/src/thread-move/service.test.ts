import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Account, AftermathRpcs, type MoveAway, type MovePeer, ThreadMoveRefused, TurnUndoRefused } from "@aftermath/contracts";
import { randomBytes } from "node:crypto";
import { Context, Effect, Exit, Fiber, Layer, Option, PubSub, Schema, Scope, Stream } from "effect";
import { Rpc } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { afterAll, beforeAll, expect, vi } from "vite-plus/test";
import type { AccountServiceShape } from "../accounts/account-service.js";
import type { ChatServiceShape, ThreadActivity } from "../chat/chat-service.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Events from "../db/events.js";
import * as Projects from "../db/projects.js";
import * as Queued from "../db/queued-messages.js";
import * as Moves from "../db/thread-moves.js";
import * as Threads from "../db/threads.js";
import * as Worktrees from "../db/worktrees.js";
import { type ArtifactsShape, makeArtifacts } from "../artifacts/service.js";
import { remotePresence } from "../remote/remote-stats.js";
import type { RemoteCaller } from "../remote/signing.js";
import { cliProjectFolderName } from "../sandbox/policy.js";
import { gitTest as test } from "../test-support/git-test.js";
import { cardWorktreePath } from "../git/worktree-location.js";
import { sandboxSkip } from "../test-support/sandbox-skip.js";
import type { PeerHttp } from "./client.js";
import type { LoginProcess } from "../accounts/agent-sign-in.js";
import { makeThreadMove, type MoveRouteAnswer, type MoveRoutes, type ThreadMoveShape } from "./service.js";

/*
 * Thread move, both machines in one process: two databases, two checkouts of one repository, the
 * other machine's routes called directly (the HTTP layer is `routes.ts`). Pull, push, a card, the
 * "resumed" worktree removal, and the refusals that leave the source as it was.
 */

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const SID = "4b0c6a2e-0d5c-4b8e-9d0a-7c1e2f3a4b5c";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "ignore" });
const out = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd }).toString().trim();

interface Machine {
  readonly name: string;
  readonly dir: string;
  readonly repo: string;
  readonly projectId: string;
  readonly sql: SqlClient.SqlClient;
  readonly moves: ThreadMoveShape;
  readonly activity: PubSub.PubSub<ThreadActivity>;
  readonly busy: Set<string>;
  readonly holds: Map<string, string>;
  readonly configDir: string;
  /** Messages the thread's agent was sent, by thread. */
  readonly sent: { threadId: string; text: string; attachments: ReadonlyArray<string> }[];
  /** What a thread says it does (`awayState`). */
  readonly away: Map<string, MoveAway>;
  /** What its threads' questions were answered (`respondToApproval`). */
  readonly answered: { threadId: string; requestId: string; decision: string }[];
  /** Threads whose paused queue was let go (`sendQueuedNow`). */
  readonly released: string[];
  /** Threads whose cut turn went on here again. */
  readonly continued: string[];
  readonly artifacts: ArtifactsShape;
  /** What each thread's row was told of the machine it works on (`setAwayView`). */
  readonly shown: Map<string, unknown>;
  /** What a thread's row has queued. */
  readonly queued: Map<string, ReadonlyArray<unknown>>;
  /** Models this machine doesn't offer. */
  readonly noModels: Set<string>;
  /** RPCs it was asked from the other machine. */
  readonly asked: { tag: string; payload: Record<string, unknown> }[];
  readonly route: { away?: (threadId: string, text: string, ids: ReadonlyArray<string>) => Effect.Effect<void, unknown> };
}

let base = "";
let scope: Scope.Closeable;
let A: Machine;
let B: Machine;
const routesOf = new Map<string, MoveRoutes>();
/** Each machine's RPCs, as its control socket answers them. */
const rpcsOf = new Map<string, (tag: string, payload: Record<string, unknown>) => Promise<unknown>>();
/** Machines that answer as one from before the project route. */
const oldHosts = new Set<string>();
/** Every answer a target gave to `POST …/import` (push). */
const importStatuses: number[] = [];
/** `POST …/in/<id>/abort` calls that fail as a dropped link before one gets through. */
let abortDrops = 0;
/** The next message arrives, and its answer does not. */
let loseAnswer = false;
/** Downloads that answer 200 with no bytes (a reset straight after the headers), and the count of calls. */
let emptyDownloads = false;
let downloadCalls = 0;

const run = <A, E>(m: Machine, e: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.runPromise(e.pipe(Effect.provideService(SqlClient.SqlClient, m.sql)) as Effect.Effect<A, E>);

/** The same, not run yet. */
const inDb = <A, E>(m: Machine, e: Effect.Effect<A, E, SqlClient.SqlClient>) => e.pipe(Effect.provideService(SqlClient.SqlClient, m.sql));
const callerFrom = (name: string): RemoteCaller => ({ deviceId: `dev-${name}`, accountId: `acc-${name}`, name, isOwner: true }) as RemoteCaller;

/** The other machine's routes as `PeerHttp` (what `client.ts` does over a link). */
/** How long each uploaded slice takes (a slow line). */
let uploadDelay = 0;
/** What JSON leaves of it. */
const overWire = (body: unknown): unknown => (body === undefined ? undefined : JSON.parse(JSON.stringify(body)));
const peerHttp = (from: string, to: string): PeerHttp => {
  const caller = callerFrom(from);
  const routes = () => routesOf.get(to)!;
  const split = (path: string) => {
    const url = new URL(path, "http://x");
    const [, , side, id, rest] = url.pathname.split("/");
    return { side, id, rest, offset: Number(url.searchParams.get("offset") ?? "0") };
  };
  const dispatch = (method: string, path: string, body: unknown) => {
    const { side, id, rest } = split(path);
    const r = routes();
    if (side === "sign-in" && id === undefined && method === "POST") return r.signInStart(caller, body);
    if (side === "sign-in" && id !== undefined && rest === undefined && method === "GET") return r.signInGet(caller, id);
    if (side === "sign-in" && id !== undefined && rest === "code" && method === "POST") return r.signInCode(caller, id, body);
    if (side === "github") return r.github(caller, method, body);
    if (side === "project" && method === "POST") return oldHosts.has(to) ? Effect.succeed<MoveRouteAnswer>({ status: 404 }) : r.project(caller, body);
    if (side === "ready" && method === "GET") {
      const query = new URL(path, "http://x").searchParams;
      return r.ready(caller, query.get("agent") ?? "", query.get("account"));
    }
    if (side === "out" && id === undefined) return r.outBegin(caller, body);
    if (side === "out" && rest === undefined && method === "GET") return r.outStatus(id!);
    if (side === "out" && rest === "commit") return r.outCommit(caller, id!, body);
    if (side === "out" && rest === "abort") return r.outAbort(caller, id!);
    if (side === "out" && rest === "resumed") return r.outResumed(id!);
    if (side === "in" && id === undefined) return r.inBegin(caller, body);
    if (side === "in" && rest === undefined && method === "GET") {
      const after = new URL(path, "http://x").searchParams.get("after");
      return r.inStatus(id!, after === null ? undefined : Number(after));
    }
    if (side === "in" && rest === "import") return r.inImport(id!);
    if (side === "in" && rest === "artifact" && method === "GET") {
      const query = new URLSearchParams(path.split("?")[1] ?? "");
      return r.inArtifact(caller, id!, query.get("artifact") ?? "", Number(query.get("version")));
    }
    if (side === "in" && rest === "artifact") return r.inArtifactPut(caller, id!, body);
    if (side === "in" && rest === "message") return r.inMessage(caller, id!, body);
    if (side === "in" && rest === "commit") return r.inCommit(caller, id!);
    if (side === "in" && rest === "abort") return r.inAbort(caller, id!);
    return Effect.succeed<MoveRouteAnswer>({ status: 404 });
  };
  return {
    name: to,
    hostId: `host-${to}`,
    json: (method, path, body) =>
      split(path).side === "in" && split(path).rest === "abort" && abortDrops > 0
        ? Promise.reject(new Error(`dropped (${abortDrops--} left)`))
        : Effect.runPromise(dispatch(method, path, overWire(body))).then((a) => {
        if (path.endsWith("/import")) importStatuses.push(a.status);
        if (loseAnswer && (body as { text?: string } | null)?.text !== undefined) {
          loseAnswer = false;
          throw new Error("dropped");
        }
        return { status: a.status, body: overWire(a.body) ?? null };
      }),
    download: async (path, sink) => {
      downloadCalls++;
      if (emptyDownloads) return 200;
      const { id, rest, offset } = split(path);
      const a = await Effect.runPromise(routes().outPart(id!, rest!, offset));
      if (a.status !== 200 || a.file === undefined) return a.status;
      const stream = a.file.length === 0 ? createReadStream("/dev/null") : createReadStream(a.file.path, { start: a.file.offset, end: a.file.offset + a.file.length - 1 });
      await sink(stream as unknown as IncomingMessage);
      return 200;
    },
    upload: async (path, file, offset, length) => {
      const { id, rest } = split(path);
      if (uploadDelay > 0) await new Promise((r) => setTimeout(r, uploadDelay));
      const input = length === 0 ? createReadStream("/dev/null") : createReadStream(file, { start: offset, end: offset + length - 1 });
      const a = await Effect.runPromise(routes().inPut(id!, rest!, offset, input));
      return { status: a.status, body: a.body ?? null };
    },
    rpc: (tag, payload) => rpcsOf.get(to)!(tag, payload as Record<string, unknown>),
    stream: (tag, payload, on) => streamsOf.get(to)!(tag, payload as Record<string, unknown>, on),
    tunnel: () => Promise.reject(new Error("no tunnel here")),
    release: () => {},
  };
};

/** AFT-645: every machine's login stand-in prints a link and a device code, then waits; `endLogin` ends the last. */
/** The account each login was started for (null: the default). */
const loginAccounts: (string | null)[] = [];
let endLogin: (code: number) => void = () => undefined;
const fakeLoginProcess = (): LoginProcess => {
  let exit: (c: number) => void = () => undefined;
  endLogin = (c) => exit(c);
  return {
    onData: (cb) => void setTimeout(() => cb("Open https://auth.example/device and enter WXYZ-98765\n"), 1),
    onExit: (cb) => {
      exit = cb;
    },
    write: () => undefined,
    kill: () => exit(137),
  };
};

/** Config dirs whose CLI says it is signed out (`checkLogin` → needs-login). */
const signedOutDirs = new Set<string>();
/** What each machine streams (a terminal's output, a file's changes). */
const streamsOf = new Map<string, (tag: string, payload: Record<string, unknown>, on: Parameters<PeerHttp["stream"]>[2]) => () => void>();

const accountsFor = (configDir: string, work: string): AccountServiceShape => {
  const make = (id: string, name: string, dir: string): Account =>
    ({ id, kind: "claude", name, configDir: dir, managed: false, shareSetup: false, status: "ok", statusAt: null, credentialWarning: false, links: [] }) as unknown as Account;
  const all = [make("claude-default", "Claude (default)", configDir), make("acc-work", "Work", work)];
  return {
    list: () => Effect.succeed(all),
    get: (id: string) => {
      const a = all.find((x) => x.id === id);
      return a === undefined ? Effect.fail({ _tag: "AccountNotFound" }) : Effect.succeed(a);
    },
    defaultFor: () => Effect.succeed(all[0]!),
    checkLogin: (id: string) => {
      const a = all.find((x) => x.id === id)!;
      return Effect.succeed({ ...a, status: signedOutDirs.has(a.configDir ?? "") ? "needs-login" : "ok" });
    },
    cliMissing: (id: string) => noCli.has(id),
  } as unknown as AccountServiceShape;
};

/** What a machine answers to the side panel's calls. */
const answers: Record<string, (payload: Record<string, unknown>) => unknown> = {
  OpenTerminal: (p) => ({ terminalId: "term-1", projectId: "p-there", threadId: p.threadId, pid: 7, shell: "bash" }),
  ListPorts: () => ({ ports: [] }),
  EditorInspectPaths: () => [{ path: "a.txt", kind: "file", openable: true, editorPath: "a.txt" }],
};

/** Cloud hosts of a team. */
const teamHosts = new Set<string>();
/** Accounts whose agent is not installed. */
const noCli = new Set<string>();

/** Machines nobody reaches, and those asked to wake. */
const awayHosts = new Set<string>();
const woken = new Set<string>();
/** Hosts whose wake is taken, and then does not start them. */
const wakeFails = new Set<string>();
/** Cloud hosts known not to run. */
const restingHosts = new Set<string>();
/** Every try to reach a host, in order. */
const dialed: string[] = [];
const reopened = new Map<string, () => Promise<unknown>>();
const reopen = (m: Machine) => reopened.get(m.name)!();

const machine = async (name: string, repo: string, cloud = false, clone?: (repo: string) => Promise<string>): Promise<Machine> => {
  const dir = join(base, name);
  mkdirSync(join(dir, "attachments"), { recursive: true });
  const ctx = await Effect.runPromise(Layer.buildWithScope(dbLayer(dir), scope));
  const sql = Context.get(ctx, SqlClient.SqlClient);
  const project = cloud ? { id: "" } : await Effect.runPromise(Projects.insertOrGet({ name: "repo", path: repo }).pipe(Effect.provideService(SqlClient.SqlClient, sql)));
  const sent: Machine["sent"] = [];
  const released: string[] = [];
  const away: Machine["away"] = new Map();
  const continued: string[] = [];
  const answered: Machine["answered"] = [];
  const shown: Machine["shown"] = new Map();
  const queued: Machine["queued"] = new Map();
  const noModels: Machine["noModels"] = new Set();
  const asked: Machine["asked"] = [];
  const route: Machine["route"] = {};
  const artifacts = makeArtifacts({ dataDir: dir, sql, renders: { grantArtifact: () => "" } });
  const uploads = new Map<string, Buffer>();
  rpcsOf.set(name, async (tag, payload) => {
    asked.push({ tag, payload });
    // As the real server puts an exit on the wire.
    const wire = Schema.encodeUnknownSync(Schema.toCodecJson(Rpc.exitSchema(AftermathRpcs.requests.get(tag) as unknown as Rpc.AnyWithProps)) as never) as (exit: unknown) => unknown;
    const ok = (value?: unknown) => overWire(wire(Exit.succeed(value)));
    const id = String(payload.attachmentId);
    if (tag === "BeginAttachment") {
      const made = `up-${name}-${uploads.size}`;
      uploads.set(made, Buffer.alloc(0));
      await Effect.runPromise(sql`INSERT INTO attachments (id, name, mime, kind, size, file_name, created_at) VALUES (${made}, ${String(payload.name)}, ${String(payload.mime)}, 'file', ${Number(payload.size)}, ${made}, '2026-12-01T00:00:00.000Z')`);
      return ok({ attachmentId: made });
    }
    if (tag === "AppendAttachmentChunk") {
      expect(payload.offset).toBe(uploads.get(id)!.byteLength);
      uploads.set(id, Buffer.concat([uploads.get(id)!, Buffer.from(String(payload.bytes), "base64")]));
      return ok();
    }
    if (tag === "CommitAttachment") {
      writeFileSync(join(dir, "attachments", id), uploads.get(id)!);
      return ok({ id, kind: "file", mime: "text/plain", size: uploads.get(id)!.byteLength, name: "n" });
    }
    if (tag === "TakeQueuedMessage") return ok({ id: payload.id, text: "later", attachments: [], createdAt: "2026-12-01T00:00:00.000Z" });
    if (answers[tag] !== undefined) return ok(answers[tag](payload));
    if (tag === "UndoTurn") return overWire(wire(Exit.fail(new TurnUndoRefused({ reason: "busy" }))));
    return ok();
  });
  const withSql = <A, E>(e: Effect.Effect<A, E, SqlClient.SqlClient>) => e.pipe(Effect.provideService(SqlClient.SqlClient, sql));
  const activity = await Effect.runPromise(PubSub.unbounded<ThreadActivity>());
  const busy = new Set<string>();
  const holds = new Map<string, string>();
  const chat = {
    claimForMove: (ids: ReadonlyArray<string>) =>
      Effect.suspend(() => {
        if (ids.some((id) => busy.has(id) || holds.has(id))) return Effect.fail({ _tag: "ThreadBusy", threadId: ids[0] });
        for (const id of ids) holds.set(id, "moving");
        return Effect.void;
      }),
    setMoveHold: (id: string, state: string | null) =>
      Effect.sync(() => {
        if (state === null) holds.delete(id);
        else holds.set(id, state);
      }),
    holdForMove: (ids: ReadonlyArray<string>) => Effect.sync(() => void ids.forEach((id) => holds.set(id, "moving"))),
    settleForMove: (ids: ReadonlyArray<string>) => Effect.sync(() => ({ stopped: busy.delete(ids[0]!) })),
    continueAfterMove: (id: string) => Effect.sync(() => void continued.push(id)),
    awayState: (id: string) => Effect.sync(() => away.get(id) ?? { state: "working", line: null }),
    mirrorMoved: (id: string, events: ReadonlyArray<{ turnId: string; body: never }>, within: Effect.Effect<void>) =>
      withSql(Effect.forEach(events, (e) => Events.append(id, e.turnId, e.body), { discard: true })).pipe(Effect.andThen(within)),
    sendMessage: (threadId: string, text: string, attachments: ReadonlyArray<string>) =>
      withSql(Events.append(threadId, "turn-sent", { type: "user-message", text })).pipe(Effect.map(() => (sent.push({ threadId, text, attachments }), { turnId: "turn-sent" }))),
    queueMessage: (threadId: string, text: string, attachments: ReadonlyArray<string>) => Effect.sync(() => (sent.push({ threadId, text, attachments }), { id: "q" })),
    addProject: (path: string) => withSql(Projects.insertOrGet({ name: path.split("/").at(-1)!, path })),
    workspaceChanged: Effect.void,
    activity: Stream.fromPubSub(activity),
    sendQueuedNow: (threadId: string) => Effect.sync(() => void released.push(threadId)),
    respondToApproval: (threadId: string, requestId: string, decision: string) =>
      requestId === "gone" ? Effect.fail({ _tag: "ApprovalNotPending" }) : Effect.sync(() => void answered.push({ threadId, requestId, decision })),
    addTurnPrompt: () => {},
    threadNow: (id: string) =>
      withSql(Threads.get(id)).pipe(
        Effect.map(Option.getOrThrow),
        Effect.map((t) => ({ title: t.title, agent: t.agent, model: t.model, permissionMode: t.permissionMode, sandbox: t.sandbox, ...(t.effort == null ? {} : { effort: t.effort }), ...(queued.has(id) ? { queue: queued.get(id) } : {}) })),
      ),
    setAwayView: (id: string, view: unknown) => Effect.sync(() => void (view === null ? shown.delete(id) : shown.set(id, view))),
    routeAway: (send: NonNullable<Machine["route"]["away"]>) => void (route.away = send),
    setAgent: (id: string, p: { model: string; effort: string | null }) => (noModels.has(p.model) ? Effect.fail({ _tag: "NotFound" }) : withSql(Threads.setModel(id, p.model, p.effort))),
    setEffort: (id: string, effort: string | null) => withSql(Threads.setEffort(id, effort)),
    setPermissionMode: (id: string, mode: "ask") => withSql(Threads.setPermissionMode(id, mode)),
    setSandbox: (id: string, mode: "on" | "off") => withSql(Threads.setSandbox(id, mode)),
    renameThread: (id: string, title: string) => withSql(Threads.rename(id, title)),
  } as unknown as ChatServiceShape;
  const configDir = join(dir, "claude");
  const make = () => Effect.runPromise(
    makeThreadMove({
      dataDir: dir,
      attachmentsDir: join(dir, "attachments"),
      chat,
      accounts: accountsFor(configDir, join(dir, "claude-work")),
      me: (): MovePeer => ({ name, hostId: `host-${name}` }),
      peer: (hostId) => Effect.sync(() => (dialed.push(hostId), awayHosts.has(hostId.replace(/^host-/, "")) ? null : peerHttp(name, hostId.replace(/^host-/, "")))),
      wake: (hostId) => Effect.sync(() => (woken.add(hostId), wakeFails.has(hostId))),
      resting: (hostId) => Effect.sync(() => restingHosts.has(hostId)),
      wakeFailed: (hostId) => Effect.sync(() => wakeFails.has(hostId)),
      wakeCheckMs: 50,
      ownCloud: (hostId) => Effect.sync(() => !teamHosts.has(hostId)),
      cardBusy: () => false,
      boardChanged: () => Effect.void,
      artifacts,
      ...(cloud ? { managed: true, projectsFolder: async () => repo, ...(clone === undefined ? {} : { clone }) } : {}),
      spawnLogin: (_agent, account) => Effect.sync(() => (loginAccounts.push(account), fakeLoginProcess())),
    }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Scope.provide(scope)),
  );
  const moves = await make();
  reopened.set(name, make);
  routesOf.set(name, moves.routes);
  return { name, dir, repo, projectId: project.id, sql, moves, activity, busy, holds, configDir, sent, released, away, continued, answered, artifacts, shown, queued, noModels, asked, route };
};

/**
 * A test that runs a whole move (bundle, transfer, import, commit: ~60 git calls) and waits for it
 * within `until`'s 10 s. In the merge check, beside every other card's runs (load average ~500
 * on 2026-12-09), each exec alone costs 100+ ms and the move lands at 10–14 s: these skip there,
 * with the marker; Review and Test still run them. Not a hang: B commits, later.
 */
const moveTest = (name: string, fn: () => Promise<void>, timeout?: number) =>
  sandboxSkip(test, name, "a whole move is ~60 git execs, past the 10 s wait on the loaded merge-check Mac")(name, fn, timeout);

/** Waits for `pred` (polling the database), at most 10 s. */
const until = async (what: string, pred: () => Promise<boolean>, ms = 10_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
};

const moveState = (m: Machine, moveId: string, direction: "in" | "out") => run(m, Moves.get(moveId, direction)).then((r) => r?.state ?? null);

/** A worktree chat on A with a commit, uncommitted work, history, an image and a session. */
const worktreeChat = async (slug: string, card?: { column: "in_progress" | "todo" }) => {
  const path = join(A.repo, ".aftermath", "worktrees", slug);
  const baseSha = out(A.repo, "rev-parse", "HEAD");
  git(A.repo, "worktree", "add", "-q", path, "-b", `aftermath/${slug}`, baseSha);
  writeFileSync(join(path, "done.txt"), "committed\n");
  git(path, "add", ".");
  git(path, "commit", "-q", "-m", "work");
  writeFileSync(join(path, "a.txt"), "uncommitted\n");
  writeFileSync(join(path, "new.txt"), "untracked\n");
  const threadId = `t-${slug}`;
  const attachmentId = `att-${slug}`;
  await run(
    A,
    Effect.gen(function* () {
      const w = yield* Worktrees.insert({ id: `w-${slug}`, projectId: A.projectId, cardId: null, threadId: null, path, branch: `aftermath/${slug}`, baseRef: null, baseSha, baseDirty: false, origin: card === undefined ? "chat" : "card" });
      yield* Threads.insert({ id: threadId, projectId: A.projectId, title: `Chat ${slug}`, agent: "claude", model: "m", effort: "max", permissionMode: "auto", accountId: "acc-work", ...(card === undefined ? { bindWorktreeId: w.id } : {}) });
      if (card !== undefined) {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE worktrees SET thread_id = ${threadId} WHERE id = ${w.id}`;
        yield* Cards.insert({ id: `card-${slug}`, projectId: A.projectId, column: card.column, rank: "a0", title: `Card ${slug}`, description: "do it", agent: "claude", model: "m", permissionMode: "auto", accountId: "acc-work" });
        yield* Cards.setThread(`card-${slug}`, threadId);
        yield* sql`UPDATE worktrees SET card_id = ${`card-${slug}`} WHERE id = ${w.id}`;
        yield* sql`INSERT INTO card_activity (id, card_id, at, text, actor) VALUES ('ca-1', ${`card-${slug}`}, '2026-12-01T00:00:00.000Z', 'Created in To do', NULL)`;
      }
      yield* Threads.setSessionId(threadId, SID);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO attachments (id, thread_id, turn_id, name, mime, kind, size, file_name, created_at)
        VALUES (${attachmentId}, ${threadId}, 'turn-1', 'shot.png', 'image/png', 'image', ${PNG.length}, ${`${attachmentId}.png`}, '2026-12-01T00:00:00.000Z')`;
      yield* Events.append(threadId, "turn-1", { type: "user-message", text: "hello", attachments: [{ id: attachmentId, name: "shot.png", mime: "image/png", kind: "image", size: PNG.length }] });
      yield* Events.append(threadId, "turn-1", { type: "text-delta", partId: "p1", text: "hi there" });
      yield* Events.append(threadId, "turn-1", { type: "turn-completed" } as never);
    }),
  );
  writeFileSync(join(A.dir, "attachments", `${attachmentId}.png`), PNG);
  const folder = join(A.dir, "claude-work", "projects", cliProjectFolderName(path));
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${SID}.jsonl`), `${JSON.stringify({ cwd: path, sessionId: SID, type: "user" })}\n`);
  return { threadId, path, attachmentId };
};

beforeAll(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-thread-move-")));
  scope = await Effect.runPromise(Scope.make());
  const repoA = join(base, "repo-a");
  mkdirSync(repoA);
  git(repoA, "init", "-q", "-b", "main");
  writeFileSync(join(repoA, "a.txt"), "a\n");
  git(repoA, "add", ".");
  git(repoA, "commit", "-q", "-m", "init");
  writeFileSync(join(repoA, ".git", "info", "exclude"), "/.aftermath/\n");
  const repoB = join(base, "repo-b");
  execFileSync("git", ["clone", "-q", repoA, repoB], { stdio: "ignore" });
  A = await machine("A", repoA);
  B = await machine("B", realpathSync(repoB));
});

afterAll(async () => {
  await Effect.runPromise(Scope.close(scope, Exit.void));
  rmSync(base, { recursive: true, force: true });
});

moveTest("pull: B continues A's worktree chat; A keeps a link; B's first completed turn removes A's worktree", async () => {
  const { threadId, path } = await worktreeChat("pull-a");
  const { moveId } = await Effect.runPromise(B.moves.continueHere("host-A", threadId));
  await until("B's commit", async () => (await moveState(B, moveId, "in")) === "committed");

  const row = (await run(B, Moves.get(moveId, "in")))!;
  const newId = row.threadId!;
  const thread = Option.getOrThrow(await run(B, Threads.get(newId)));
  expect(thread.title).toBe("Chat pull-a");
  expect(thread.move).toBeUndefined();
  expect(thread.accountId).toBe("acc-work");
  // AFT-642: the picked effort moves with the chat.
  expect(thread.effort).toBe("max");
  expect(thread.worktree?.branch).toBe("aftermath/pull-a");
  expect(B.holds.has(newId)).toBe(false);
  // History, with the image under a new id, and the move's notice last.
  const events = await run(B, Events.after(newId, 0, 100));
  expect(events.map((e) => e.body.type)).toEqual(["user-message", "text-delta", "turn-completed", "notice"]);
  // In the last turn: one of its own would never end.
  expect(events.at(-1)!.turnId).toBe(events[0]!.turnId);
  const message = events[0]!.body as unknown as { attachments: { id: string }[] };
  const newAttachment = message.attachments[0]!.id;
  expect(newAttachment).not.toBe("att-pull-a");
  const sql = B.sql;
  const att = await Effect.runPromise(sql<{ fileName: string; threadId: string }>`SELECT file_name AS fileName, thread_id AS threadId FROM attachments WHERE id = ${newAttachment}`);
  expect(att[0]?.threadId).toBe(newId);
  expect(readFileSync(join(B.dir, "attachments", att[0]!.fileName)).equals(PNG)).toBe(true);
  // The worktree: the commit, and the uncommitted work unstaged.
  const wt = cardWorktreePath(realpathSync(B.repo), "pull-a");
  expect(readFileSync(join(wt, "done.txt"), "utf8")).toBe("committed\n");
  expect(readFileSync(join(wt, "a.txt"), "utf8")).toBe("uncommitted\n");
  expect(readFileSync(join(wt, "new.txt"), "utf8")).toBe("untracked\n");
  // The session, under B's folder for the new cwd, its cwd rewritten.
  const session = join(B.dir, "claude-work", "projects", cliProjectFolderName(wt), `${SID}.jsonl`);
  expect(JSON.parse(readFileSync(session, "utf8").trim()).cwd).toBe(wt);

  // A: a read-only link to B; the session let go; the worktree still there until B resumes.
  const source = Option.getOrThrow(await run(A, Threads.get(threadId)));
  expect(source.move).toEqual({ state: "moved", peer: { name: "B", hostId: "host-B" } });
  expect(source.agentSessionId).toBeNull();
  expect(A.holds.get(threadId)).toBe("moved");
  expect(existsSync(path)).toBe(true);

  await Effect.runPromise(PubSub.publish(B.activity, { type: "turn-ended", threadId: newId, turnId: "x", outcome: "completed", origin: "owner", at: Date.now() } as ThreadActivity));
  await until("A's worktree removal", async () => !existsSync(path));
  expect(out(A.repo, "rev-parse", "--verify", "aftermath/pull-a")).toMatch(/^[0-9a-f]{40}$/);
  // The worktree goes first, then the move's state is written: wait for the write, not race it.
  await until("A's move marked done", async () => (await moveState(A, moveId, "out")) === "done");
});

moveTest("bring back: A pulls a thread it moved to B, before and after B's first turn", async () => {
  for (const [slug, resumed] of [["back-a", false], ["back-b", true]] as const) {
    const { threadId } = await worktreeChat(slug);
    const { moveId: away } = await Effect.runPromise(A.moves.moveTo(threadId, "host-B"));
    await until("A's commit", async () => ["committed", "done"].includes((await moveState(A, away, "out")) ?? ""));
    const there = (await run(A, Moves.get(away, "out")))!.peerThreadId!;
    await until("B's hold gone", async () => !B.holds.has(there));
    if (resumed) {
      writeFileSync(join(cardWorktreePath(realpathSync(B.repo), slug), "there.txt"), "made on B\n");
      git(cardWorktreePath(realpathSync(B.repo), slug), "add", "there.txt");
      git(cardWorktreePath(realpathSync(B.repo), slug), "commit", "-m", "on B");
    }
    const { moveId: home } = await Effect.runPromise(A.moves.bringBack(threadId));
    await until("A's import", async () => ["committed", "failed"].includes((await moveState(A, home, "in")) ?? ""));
    const row = (await run(A, Moves.get(home, "in")))!;
    expect(row.error).toBeNull();
    // A new thread here with the worktree, its uncommitted work and what B added; B keeps the link.
    expect(row.threadId).not.toBe(threadId);
    expect(row.sourceThreadId).toBe(there);
    const thread = Option.getOrThrow(await run(A, Threads.get(row.threadId!)));
    expect(thread.worktree?.branch).toBe(`aftermath/${slug}`);
    const back = cardWorktreePath(realpathSync(A.repo), slug);
    expect(readFileSync(join(back, "new.txt"), "utf8")).toBe("untracked\n");
    expect(existsSync(join(back, "there.txt"))).toBe(resumed);
    expect(Option.getOrThrow(await run(B, Threads.get(there))).move?.state).toBe("moved");
  }
  // Away and back again: the folder is the one the first return made, and the link left there still names it.
  const again = Option.getOrThrow(await run(A, Threads.listAll().pipe(Effect.map((all) => Option.fromNullishOr(all.find((t) => t.worktree?.branch === "aftermath/back-a" && t.move === undefined))))));
  await Effect.runPromise(PubSub.publish(A.activity, { type: "turn-ended", threadId: again.id, turnId: "x", outcome: "completed", origin: "owner", at: Date.now() } as ThreadActivity));
  await until("B's worktree gone", async () => !existsSync(cardWorktreePath(realpathSync(B.repo), "back-a")));
  const { moveId: away } = await Effect.runPromise(A.moves.moveTo(again.id, "host-B"));
  await until("A's second commit", async () => ["committed", "done", "failed"].includes((await moveState(A, away, "out")) ?? ""));
  const there = (await run(A, Moves.get(away, "out")))!;
  expect(there.error).toBeNull();
  await until("B's second hold gone", async () => !B.holds.has(there.peerThreadId!));
  const { moveId: home } = await Effect.runPromise(A.moves.bringBack(again.id));
  await until("A's second import", async () => ["committed", "failed"].includes((await moveState(A, home, "in")) ?? ""));
  expect((await run(A, Moves.get(home, "in")))!.error).toBeNull();
  // A thread that never left has nowhere to come back from.
  const { threadId } = await worktreeChat("back-c");
  expect(Exit.isFailure(await Effect.runPromiseExit(A.moves.bringBack(threadId)))).toBe(true);
}, 40_000);

moveTest("a card moves with its thread: same column, paused, its history as activity; A's card goes", async () => {
  const { threadId } = await worktreeChat("card-a", { column: "in_progress" });
  const { moveId } = await Effect.runPromise(B.moves.continueHere("host-A", threadId));
  await until("B's commit", async () => (await moveState(B, moveId, "in")) === "committed");
  const newId = (await run(B, Moves.get(moveId, "in")))!.threadId!;
  const card = Option.getOrThrow(await run(B, Cards.byThread(newId)));
  expect(card.column).toBe("in_progress");
  expect(card.attention).toBe("interrupted");
  expect(card.title).toBe("Card card-a");
  expect(card.slug).toBe("card-a");
  const lines = await Effect.runPromise(B.sql<{ text: string }>`SELECT text FROM card_activity WHERE card_id = ${card.id} ORDER BY at`);
  expect(lines.map((l) => l.text)).toContain("Created in To do");
  expect(lines.map((l) => l.text)).toContain("Moved from A, paused until you resume it");
  expect(Option.isNone(await run(A, Cards.get("card-card-a")))).toBe(true);
});

moveTest("push: A moves its own thread to B (a host that never dials A)", async () => {
  const { threadId } = await worktreeChat("push-a");
  const { moveId } = await Effect.runPromise(A.moves.moveTo(threadId, "host-B"));
  await until("B's commit", async () => (await moveState(B, moveId, "in")) === "committed");
  await until("A's commit", async () => (await moveState(A, moveId, "out")) === "committed");
  const newId = (await run(B, Moves.get(moveId, "in")))!.threadId!;
  expect(Option.getOrThrow(await run(B, Threads.get(newId))).title).toBe("Chat push-a");
  expect(readFileSync(join(cardWorktreePath(realpathSync(B.repo), "push-a"), "a.txt"), "utf8")).toBe("uncommitted\n");
  expect(Option.getOrThrow(await run(A, Threads.get(threadId))).move?.state).toBe("moved");
  // The source records the thread the target made.
  expect((await run(A, Moves.get(moveId, "out")))?.peerThreadId).toBe(newId);
  // The import ran on the target's own fiber (asked again while it ran), and exactly once.
  expect(importStatuses[0]).toBe(202);
  expect(importStatuses.at(-1)).toBe(200);
  const titled = await Effect.runPromise(B.sql<{ n: number }>`SELECT COUNT(*) AS n FROM threads WHERE title = 'Chat push-a'`);
  expect(titled[0]?.n).toBe(1);
});

moveTest("a big thread's upload shows how far it is while it runs, not only at its end", async () => {
  const { threadId, path } = await worktreeChat("push-big");
  writeFileSync(join(path, "big.bin"), randomBytes(20 * 1024 * 1024));
  uploadDelay = 400;
  const seen: number[] = [];
  const watching = Effect.runFork(Stream.runForEach(A.moves.watch, (list) => Effect.sync(() => void seen.push(...list.filter((m) => m.threadId === threadId && m.bytesTotal > 0).map((m) => m.bytesDone / m.bytesTotal)))));
  try {
    const { moveId } = await Effect.runPromise(A.moves.moveTo(threadId, "host-B"));
    await until("A's commit", async () => (await moveState(A, moveId, "out")) === "committed", 20_000);
    expect(seen.filter((x) => x > 0 && x < 1).length).toBeGreaterThan(0);
  } finally {
    uploadDelay = 0;
    await Effect.runPromise(Fiber.interrupt(watching));
  }
}, 30_000);

test("an imported move is not cancelled on the target: only the source may undo it", async () => {
  const moveId = "0f1e2d3c-4b5a-4968-8776-655443322110";
  const imported = { projectId: B.projectId, projectRoot: B.repo, threadIds: ["t-imported"], rootThreadId: "t-imported", cardId: null, applied: null, tipSha: null, attachmentFiles: [] };
  await run(
    B,
    Effect.gen(function* () {
      yield* Threads.insert({ id: "t-imported", projectId: B.projectId, title: "Imported", agent: "claude", model: "m", permissionMode: "auto", accountId: "claude-default" });
      yield* Moves.insert({ moveId, direction: "in", mode: "pull", threadId: "t-imported", sourceThreadId: "s", title: "Imported", peer: { name: "A", hostId: null }, state: "imported", bytesTotal: 0, manifest: null, now: Date.now() });
      yield* Moves.update(moveId, "in", { imported: JSON.stringify(imported) }, Date.now());
    }),
  );
  await Effect.runPromise(B.moves.cancel(moveId));
  expect(await moveState(B, moveId, "in")).toBe("imported");
  // A host's window reaches only its own host's moves.
  const other = await Effect.runPromiseExit(B.moves.cancel(moveId, "host-elsewhere"));
  expect(Exit.isFailure(other)).toBe(true);
  expect(Option.isSome(await run(B, Threads.get("t-imported")))).toBe(true);
});

test("a thread another machine fetches keeps this one awake, until no byte moved for a while", async () => {
  const moveId = "1a2b3c4d-4b5a-4968-8776-655443322110";
  const { threadId } = await worktreeChat("awake-a");
  expect(await Effect.runPromise(A.moves.receiving)).toBe(false);
  await run(A, Moves.insert({ moveId, direction: "out", mode: "pull", threadId, sourceThreadId: threadId, title: "Awake", peer: { name: "B", hostId: null }, state: "moving", bytesTotal: 0, manifest: null, now: Date.now() }));
  expect(await Effect.runPromise(A.moves.receiving)).toBe(true);
  await run(A, Moves.update(moveId, "out", {}, Date.now() - 11 * 60_000));
  expect(await Effect.runPromise(A.moves.receiving)).toBe(false);
  await run(A, Moves.update(moveId, "out", { state: "aborted" }, Date.now()));
  expect(await Effect.runPromise(A.moves.receiving)).toBe(false);
});

test("a busy thread is refused and nothing changes on either side", async () => {
  const { threadId } = await worktreeChat("busy-a");
  A.busy.add(threadId);
  const exit = await Effect.runPromiseExit(B.moves.continueHere("host-A", threadId));
  expect(Exit.isFailure(exit)).toBe(true);
  const error = Exit.isFailure(exit) ? exit.cause.reasons.find((r) => r._tag === "Fail") : undefined;
  expect((error as { error?: ThreadMoveRefused } | undefined)?.error?.reason).toBe("busy");
  expect(Option.getOrThrow(await run(A, Threads.get(threadId))).move).toBeUndefined();
  A.busy.delete(threadId);
});

moveTest("resumed: A's worktree goes even after the owner deleted A's 'moved' stub", async () => {
  const { threadId, path } = await worktreeChat("stub-gone");
  const { moveId } = await Effect.runPromise(B.moves.continueHere("host-A", threadId));
  await until("B's commit", async () => (await moveState(B, moveId, "in")) === "committed");
  const newId = (await run(B, Moves.get(moveId, "in")))!.threadId!;
  // The stub goes (a `moved` stub may be deleted): `worktrees.thread_id` becomes NULL.
  await run(A, Threads.remove(threadId));
  expect(Option.isNone(await run(A, Worktrees.byThread(threadId)))).toBe(true);
  expect(existsSync(path)).toBe(true);

  await Effect.runPromise(PubSub.publish(B.activity, { type: "turn-ended", threadId: newId, turnId: "x", outcome: "completed", origin: "owner", at: Date.now() } as ThreadActivity));
  await until("A's worktree removal", async () => !existsSync(path));
  await until("A's move marked done", async () => (await moveState(A, moveId, "out")) === "done");
  expect(Option.getOrThrow(await run(A, Worktrees.get("w-stub-gone"))).state).toBe("removed");
});

test("push cancelled after the target imported: the abort is told again until the target hears it", async () => {
  const moveId = "1a2b3c4d-5e6f-4071-8293-a4b5c6d7e8f9";
  const imported = { projectId: B.projectId, projectRoot: B.repo, threadIds: ["t-arrived"], rootThreadId: "t-arrived", cardId: null, applied: null, tipSha: null, attachmentFiles: [] };
  await run(
    B,
    Effect.gen(function* () {
      yield* Threads.insert({ id: "t-arrived", projectId: B.projectId, title: "Arrived", agent: "claude", model: "m", permissionMode: "auto", accountId: "claude-default" });
      yield* Moves.insert({ moveId, direction: "in", mode: "push", threadId: "t-arrived", sourceThreadId: "t-leaving", title: "Arrived", peer: { name: "A", hostId: null }, state: "imported", bytesTotal: 0, manifest: null, now: Date.now() });
      yield* Moves.update(moveId, "in", { imported: JSON.stringify(imported) }, Date.now());
    }),
  );
  await run(
    A,
    Effect.gen(function* () {
      yield* Threads.insert({ id: "t-leaving", projectId: A.projectId, title: "Leaving", agent: "claude", model: "m", permissionMode: "auto", accountId: "claude-default" });
      yield* Moves.setThreadMove("t-leaving", "moving", { name: "B", hostId: "host-B" });
      yield* Moves.insert({ moveId, direction: "out", mode: "push", threadId: "t-leaving", sourceThreadId: "t-leaving", threadIds: ["t-leaving"], title: "Leaving", peer: { name: "B", hostId: "host-B" }, state: "moving", bytesTotal: 0, manifest: null, now: Date.now() });
    }),
  );
  A.holds.set("t-leaving", "moving");
  // The link drops for the first two tries.
  abortDrops = 2;
  await Effect.runPromise(A.moves.cancel(moveId));
  expect(await moveState(A, moveId, "out")).toBe("aborted");
  expect(A.holds.has("t-leaving")).toBe(false);
  await until("B's abort", async () => (await moveState(B, moveId, "in")) === "aborted");
  expect(abortDrops).toBe(0);
  expect(Option.isNone(await run(B, Threads.get("t-arrived")))).toBe(true);
  await until("A's abort marked told", async () => (await run(A, Moves.get(moveId, "out")))?.peerAbort === false);
});

moveTest("a download answered 200 with no bytes backs off instead of looping", async () => {
  const { threadId } = await worktreeChat("empty-dl");
  emptyDownloads = true;
  downloadCalls = 0;
  const { moveId } = await Effect.runPromise(B.moves.continueHere("host-A", threadId));
  await until("the first download", async () => downloadCalls > 0);
  await new Promise((r) => setTimeout(r, 1_500));
  // Backoff from 1 s: a few calls, not a tight loop.
  expect(downloadCalls).toBeLessThanOrEqual(3);
  emptyDownloads = false;
  await until("B's commit", async () => (await moveState(B, moveId, "in")) === "committed");
  // The 1.5 s wait plus the backoff's next step (1 s, 2 s, 4 s…) before the commit: past the 5 s default.
}, 30_000);

// A plain test (follow-ups batch 4): it stops before the import and commit, and it was not among
// the merge check's observed timeouts, so the merge check keeps the refusal and unfreeze path.
// AFT-644: credentials are never copied, so a target whose agent CLI is signed out refuses up front.
test("push to a target whose agent CLI is signed out is refused before anything moves", async () => {
  const { threadId } = await worktreeChat("signed-out-a");
  // The account the thread arrives on: "Work", by its name.
  signedOutDirs.add(join(B.dir, "claude-work"));
  try {
    const exit = await Effect.runPromiseExit(A.moves.moveTo(threadId, "host-B"));
    const error = Exit.isFailure(exit) ? exit.cause.reasons.find((r) => r._tag === "Fail") : undefined;
    expect((error as { error?: ThreadMoveRefused } | undefined)?.error?.reason).toBe("agent-signed-out");
    const movesOf = async (m: Machine) => (await Effect.runPromise(m.sql<{ n: number }>`SELECT COUNT(*) AS n FROM thread_moves WHERE thread_id = ${threadId} OR source_thread_id = ${threadId}`))[0]!.n;
    expect(await movesOf(A)).toBe(0);
    expect(await movesOf(B)).toBe(0);
    expect(Option.getOrThrow(await run(A, Threads.get(threadId))).move).toBeUndefined();
    expect(A.holds.has(threadId)).toBe(false);
  } finally {
    signedOutDirs.delete(join(B.dir, "claude-work"));
  }
});

// AFT-661: the account the thread would arrive on is asked about, not the target's default one.
test("the readiness check and the sign-in are about the account the thread arrives on", async () => {
  const { threadId } = await worktreeChat("work-account");
  const refusal = async () => {
    const exit = await Effect.runPromiseExit(A.moves.moveTo(threadId, "host-B"));
    const error = Exit.isFailure(exit) ? exit.cause.reasons.find((r) => r._tag === "Fail") : undefined;
    return (error as { error?: ThreadMoveRefused } | undefined)?.error?.reason;
  };
  const work = join(B.dir, "claude-work");
  signedOutDirs.add(work);
  try {
    expect(await refusal()).toBe("agent-signed-out");
    const ready = (account: string | null) => Effect.runPromise(B.moves.routes.ready(callerFrom("A"), "claude", account));
    expect((await ready("Work")).body).toEqual({ signedIn: false });
    expect((await ready(null)).body).toEqual({ signedIn: true });
    // Signed out on the default only: the thread's own account can run there.
    signedOutDirs.delete(work);
    signedOutDirs.add(B.configDir);
    expect((await ready("Work")).body).toEqual({ signedIn: true });
    expect((await ready("No such account")).body).toEqual({ signedIn: false });
    // It says the account has a config folder of its own: the plain login in a terminal is no way out.
    expect(await Effect.runPromise(A.moves.startSignIn("host-B", "claude", { threadId }))).toMatchObject({ ownConfig: true });
    expect(loginAccounts.at(-1)).toBe("Work");
    await Effect.runPromise(A.moves.startSignIn("host-B", "claude"));
    expect(loginAccounts.at(-1)).toBeNull();
    // An account picked there by name is the one signed in, not another one made for it.
    await Effect.runPromise(A.moves.startSignIn("host-B", "claude", { account: "Work" }));
    expect(loginAccounts.at(-1)).toBe("Work");
  } finally {
    signedOutDirs.delete(work);
    signedOutDirs.delete(B.configDir);
  }
});

test("a target signed in answers ready; an agent without accounts is never refused", async () => {
  const ready = (agent: string) => Effect.runPromise(B.moves.routes.ready(callerFrom("A"), agent));
  expect(await ready("claude")).toEqual({ status: 200, body: { signedIn: true } });
  signedOutDirs.add(B.configDir);
  try {
    expect(await ready("claude")).toEqual({ status: 200, body: { signedIn: false } });
    expect(await ready("scripted")).toEqual({ status: 200, body: { signedIn: true } });
  } finally {
    signedOutDirs.delete(B.configDir);
  }
  // Not installed there: its check says nothing, and it is not signed in either.
  noCli.add("claude-default");
  try {
    expect(await ready("claude")).toEqual({ status: 200, body: { signedIn: false } });
  } finally {
    noCli.delete("claude-default");
  }
});

test("a target without the project refuses after the transfer; the source unfreezes", async () => {
  const { threadId } = await worktreeChat("noproj-a");
  // B forgets the project for this one move.
  await Effect.runPromise(B.sql`UPDATE projects SET path = ${join(base, "elsewhere")} WHERE id = ${B.projectId}`);
  const { moveId } = await Effect.runPromise(B.moves.continueHere("host-A", threadId));
  await until("B's failure", async () => (await moveState(B, moveId, "in")) === "failed");
  await Effect.runPromise(B.sql`UPDATE projects SET path = ${B.repo} WHERE id = ${B.projectId}`);
  expect((await run(B, Moves.get(moveId, "in")))?.error).toBe("no-project");
  await until("A's abort", async () => (await moveState(A, moveId, "out")) === "aborted");
  expect(Option.getOrThrow(await run(A, Threads.get(threadId))).move).toBeUndefined();
  expect(A.holds.has(threadId)).toBe(false);
});

// AFT-645: the owner signs the agent in on the other machine from here, through the move link.
test("a sign-in started from A runs on B: its link and code, then done", async () => {
  const started = await Effect.runPromise(A.moves.startSignIn("host-B", "codex"));
  expect(started).toMatchObject({ agent: "codex", state: "started", url: "https://auth.example/device", deviceCode: "WXYZ-98765" });
  endLogin(0);
  await expect.poll(async () => (await Effect.runPromise(A.moves.getSignIn("host-B", started.id))).state).toBe("done");
  expect((await Effect.runPromise(A.moves.getSignIn("host-B", "00000000-0000-4000-8000-000000000000"))).failure).toBe("gone");
  expect(await Effect.runPromise(B.moves.routes.signInStart({ ...callerFrom("A"), isOwner: false } as RemoteCaller, { agent: "codex" }))).toEqual({ status: 404 });
  expect(await Effect.runPromise(A.moves.agentSignIns("host-B"))).toEqual([
    { agent: "claude", signedIn: true },
    { agent: "codex", signedIn: true },
    { agent: "antigravity", signedIn: true },
  ]);
});

test("a machine not reached for a sign-in: a named account counts as having its own folder, except where the login is in the keyring", async () => {
  for (const agent of ["claude", "antigravity"] as const) {
    const id = `offline-${agent}`;
    await run(A, Threads.insert({ id, projectId: A.projectId, title: id, agent, model: "m", permissionMode: "auto", accountId: "acc-work" }));
    const s = await Effect.runPromise(A.moves.startSignIn("host-none", agent, id === undefined ? {} : { threadId: id }));
    expect(s.failure).toBe("offline");
    expect(s.ownConfig).toBe(agent === "claude" ? true : undefined);
  }
});

/** An Aftermath Cloud host that has no project yet. */
let hosts = 0;
const cloudHost = async (clone?: (repo: string, folder: string) => Promise<string>) => {
  const name = `C${++hosts}`;
  const folder = join(base, `${name}-code`);
  mkdirSync(folder);
  return machine(name, folder, true, clone === undefined ? undefined : (repo) => clone(repo, folder));
};
const rootThread = (id: string) =>
  run(A, Threads.insert({ id, projectId: A.projectId, title: `Cloud ${id}`, agent: "claude", model: "m", permissionMode: "auto", accountId: "claude-default" }));

moveTest("cloud: a thread's first message starts on a host without the project, from the folder as it is", async () => {
  const C = await cloudHost();
  writeFileSync(join(A.repo, "a.txt"), "changed in the folder\n");
  try {
    await rootThread("first");
    writeFileSync(join(A.dir, "attachments", "att-first.png"), PNG);
    await Effect.runPromise(A.sql`INSERT INTO attachments (id, thread_id, turn_id, name, mime, kind, size, file_name, created_at) VALUES ('att-first', NULL, NULL, 'shot.png', 'image/png', 'image', ${PNG.length}, 'att-first.png', '2026-12-01T00:00:00.000Z')`);
    const { moveId } = await Effect.runPromise(A.moves.moveTo("first", `host-${C.name}`, { start: { text: "build it", attachments: ["att-first"] } }));
    await until("the message there", async () => C.sent.length > 0);
    const there = (await run(C, Moves.get(moveId, "in")))!.threadId!;
    expect(C.sent[0]).toMatchObject({ threadId: there, text: "build it" });
    expect(C.sent[0]!.attachments).toHaveLength(1);
    expect(C.sent[0]!.attachments[0]).not.toBe("att-first");
    // The project was made from the bundle: its branch and commit; the thread works on a branch of its own.
    const project = join(base, `${C.name}-code`, "repo");
    expect(out(project, "rev-parse", "HEAD")).toBe(out(A.repo, "rev-parse", "HEAD"));
    expect(readFileSync(join(project, "a.txt"), "utf8")).toBe("a\n");
    const thread = Option.getOrThrow(await run(C, Threads.get(there)));
    expect(thread.worktree?.branch).toMatch(/^aftermath\/cloud-first-/);
    expect(readFileSync(join(Option.getOrThrow(await run(C, Worktrees.byThread(there))).path, "a.txt"), "utf8")).toBe("changed in the folder\n");
    // The folder it left is untouched, with no branch made in it.
    expect(readFileSync(join(A.repo, "a.txt"), "utf8")).toBe("changed in the folder\n");
    expect(out(A.repo, "branch", "--list", "aftermath/cloud-first-*")).toBe("");
    // Its copy here follows what it does there.
    await run(C, Events.append(there, "turn-sent", { type: "text-delta", partId: "p", text: "done" }));
    await until("the copy", async () => (await run(A, Events.after("first", 0, 100))).some((e) => e.body.type === "text-delta" && e.body.text === "done"));
    expect((await run(A, Events.after("first", 0, 100))).filter((e) => e.body.type === "user-message")).toHaveLength(1);

    // A message written on the copy goes to it.
    const before = Date.now();
    await Effect.runPromise(A.moves.message("first", "and this"));
    expect(remotePresence().lastCallAt).toBeGreaterThanOrEqual(before);
    // One refused is said again by the source itself: no sign of a person.
    const used = remotePresence().lastCallAt;
    await new Promise((r) => setTimeout(r, 5));
    expect((await Effect.runPromise(C.moves.routes.inMessage(callerFrom("A"), crypto.randomUUID(), { text: "hi" }))).status).toBe(404);
    expect(remotePresence().lastCallAt).toBe(used);
    expect(C.sent.at(-1)).toMatchObject({ threadId: there, text: "and this" });
    expect(C.released).toEqual([]);
    // It never waits behind a queue that a failed turn paused there, and the same words waiting are not said twice.
    await run(C, Queued.append({ id: "held", threadId: there, text: "go on", attachments: [], actor: undefined, actorIsOwner: true }));
    await run(C, Queued.pause(there, { reason: "failed" }));
    const said = C.sent.length;
    await Effect.runPromise(A.moves.message("first", "go on"));
    expect(C.sent).toHaveLength(said);
    expect(C.released).toEqual([there]);
    // One that waits for its own time keeps it.
    await run(C, Queued.pause(there, { until: new Date(Date.now() + 3_600_000).toISOString() }));
    await Effect.runPromise(A.moves.message("first", "and more"));
    expect(C.sent.at(-1)).toMatchObject({ threadId: there, text: "and more" });
    expect(C.released).toEqual([there]);
    await run(C, Queued.remove(there, "held"));
    await run(C, Queued.unpause(there));

    // What it asks there comes with it, and the answer given on the copy goes back.
    const ask = { type: "approval-request" as const, requestId: "r1", toolCallId: "c1", toolName: "Bash", input: { command: "ls" }, reason: "ask-mode" as const, path: null, allowAlways: true };
    C.away.set(there, { state: "asking", line: "Wants to use Bash", asks: [ask] });
    const awayNow = async () => (await Effect.runPromise(A.moves.watch.pipe(Stream.runHead, Effect.map(Option.getOrThrow)))).find((v) => v.threadId === "first")?.away;
    await until("its question", async () => (await awayNow())?.asks?.[0]?.requestId === "r1");
    expect((await awayNow())?.asks).toEqual([ask]);
    expect((await awayNow())?.waiting).toEqual({ requestId: "r1", kind: "approval", text: "Wants to run a command", detail: "ls" });
    await Effect.runPromise(A.moves.answer("first", { requestId: "r1", decision: "approve" }));
    expect(C.answered).toEqual([{ threadId: there, requestId: "r1", decision: "approve" }]);
    // One this app can't show (a newer host's): its line alone, and the thread is still followed.
    C.away.set(there, { state: "asking", line: "Something new", asks: [{ ...ask, reason: "new-reason" as never }] });
    await until("the line of a newer question", async () => (await awayNow())?.line === "Something new");
    expect((await awayNow())?.asks).toBeUndefined();
    C.away.set(there, { state: "working", line: null });
    await until("at work again", async () => (await awayNow())?.state === "working");
    expect((await awayNow())?.asks).toBeUndefined();
    // Answered meanwhile in that machine's own window: no error here.
    await Effect.runPromise(A.moves.answer("first", { requestId: "gone", decision: "deny" }));

    // A second one finds the project; it waits until its agent is signed in there.
    await rootThread("second");
    signedOutDirs.add(C.configDir);
    const { moveId: second } = await Effect.runPromise(A.moves.moveTo("second", `host-${C.name}`, { start: { text: "again", attachments: [] } }));
    const views = () => Effect.runPromise(A.moves.watch.pipe(Stream.runHead, Effect.map(Option.getOrThrow)));
    await until("what it waits for", async () => (await views()).find((v) => v.moveId === second)?.waits === "agent");
    expect((await views()).find((v) => v.moveId === second)?.message).toBe("again");
    signedOutDirs.delete(C.configDir);
    await until("the second message", async () => C.sent.some((s) => s.text === "again"));
    expect(await run(C, Projects.list())).toHaveLength(1);
  } finally {
    git(A.repo, "checkout", "--", "a.txt");
  }
}, 40_000);

moveTest("cloud: a host without the project gets it from GitHub when it can, else from this Mac", async () => {
  git(A.repo, "remote", "add", "origin", "git@github.com:acme/api.git");
  const remote = join(base, "github-api");
  git(base, "clone", "-q", "--bare", A.repo, remote);
  // Only here: the bundle still brings it.
  writeFileSync(join(A.repo, "here-only.txt"), "not pushed\n");
  git(A.repo, "add", "here-only.txt");
  git(A.repo, "commit", "-q", "-m", "not pushed");
  const asked: string[] = [];
  const start = async (C: Machine, id: string) => {
    await rootThread(id);
    await Effect.runPromise(A.moves.moveTo(id, `host-${C.name}`, { start: { text: id, attachments: [] } }));
    await until("the message there", async () => C.sent.some((s) => s.text === id));
    const there = C.sent.find((s) => s.text === id)!.threadId;
    const [project] = await run(C, Projects.list());
    expect(await run(C, Projects.list())).toHaveLength(1);
    return { project: project!.path, work: Option.getOrThrow(await run(C, Worktrees.byThread(there))).path };
  };
  try {
    const C: Machine = await cloudHost(async (repo, folder) => {
      asked.push(repo);
      // It does not go to sleep meanwhile.
      expect(await Effect.runPromise(C.moves.receiving)).toBe(true);
      git(folder, "clone", "-q", remote, "api");
      return realpathSync(join(folder, "api"));
    });
    const got = await start(C, "from-github");
    expect(got.project.endsWith("/api")).toBe(true);
    expect(readFileSync(join(got.work, "here-only.txt"), "utf8")).toBe("not pushed\n");
    // It has it now.
    await start(C, "from-github-2");
    expect(asked).toEqual(["acme/api"]);
    expect(await Effect.runPromise(C.moves.receiving)).toBe(false);

    // Private, or gone: from this Mac, and GitHub is not asked again for a while.
    const D = await cloudHost(async (repo) => (asked.push(repo), Promise.reject(new Error("no access"))));
    expect((await start(D, "no-access")).project.endsWith("/repo")).toBe(true);
    expect(asked).toEqual(["acme/api", "acme/api"]);

    // Another history under that name is not the project: its folder goes again.
    const E = await cloudHost(async (_repo, folder) => {
      const other = join(folder, "api");
      mkdirSync(other);
      git(other, "init", "-q");
      writeFileSync(join(other, "x"), "x");
      git(other, "add", ".");
      git(other, "commit", "-q", "-m", "other");
      return realpathSync(other);
    });
    const made = await start(E, "other-history");
    expect(made.project.endsWith("/repo")).toBe(true);
    expect(existsSync(join(base, `${E.name}-code`, "api"))).toBe(false);
  } finally {
    git(A.repo, "remote", "remove", "origin");
  }
}, 60_000);

moveTest("cloud: a thread there is used as one here: files, settings, commands and pages", async () => {
  const C = await cloudHost();
  await rootThread("full");
  const { moveId } = await Effect.runPromise(A.moves.moveTo("full", `host-${C.name}`, { start: { text: "begin", attachments: [] } }));
  await until("the message there", async () => C.sent.length > 0);
  const there = (await run(C, Moves.get(moveId, "in")))!.threadId!;
  const rowOf = async (m: Machine, id: string) => Option.getOrThrow(await run(m, Threads.get(id)));
  const call = (tag: string, payload: Record<string, unknown>, here: Effect.Effect<unknown> = Effect.die("ran here")) =>
    Effect.runPromiseExit(A.moves.elsewhere(AftermathRpcs.requests.get(tag) as never, payload, here) as Effect.Effect<unknown, unknown>);
  await until("the first look", async () => Moves.awayOf((await run(A, Moves.get(moveId, "out")))!)?.thread !== undefined);

  // A file goes there in chunks, whole, and stays this machine's own in the copy.
  const big = randomBytes(524_288 + 100);
  writeFileSync(join(A.dir, "attachments", "clip.bin"), big);
  await Effect.runPromise(A.sql`INSERT INTO attachments (id, name, mime, kind, size, file_name, created_at) VALUES ('clip', 'clip.bin', 'application/octet-stream', 'file', ${big.byteLength}, 'clip.bin', '2026-12-01T00:00:00.000Z')`);
  await Effect.runPromise(A.moves.message("full", "", { attachmentIds: ["clip"] }));
  const sent = C.sent.at(-1)!;
  expect(sent).toMatchObject({ threadId: there, text: "" });
  expect(readFileSync(join(C.dir, "attachments", sent.attachments[0]!)).equals(big)).toBe(true);
  await run(C, Events.append(there, "turn-clip", { type: "user-message", text: "", attachments: [{ id: sent.attachments[0]!, kind: "file", mime: "application/octet-stream", size: big.byteLength, name: "clip.bin" }] } as never));
  await until("the file on the copy", async () => (await Effect.runPromise(A.sql`SELECT 1 FROM attachments WHERE id = 'clip' AND thread_id = 'full' AND turn_id = 'turn-clip'`)).length === 1);
  expect((await run(A, Events.after("full", 0, 100))).flatMap((e) => (e.body.type === "user-message" ? (e.body.attachments ?? []) : [])).map((a) => a.id)).toEqual(["clip"]);

  // Set here: there as soon as it is reached. Set there: here.
  await call("SetPermissionMode", { threadId: "full", mode: "ask" }, Effect.orDie(inDb(A, Threads.setPermissionMode("full", "ask"))));
  await until("the mode there", async () => (await rowOf(C, there)).permissionMode === "ask");
  await run(C, Threads.rename(there, "Named there"));
  await until("the title here", async () => (await rowOf(A, "full")).title === "Named there");
  expect((await rowOf(A, "full")).permissionMode).toBe("ask");
  await call("SetThreadSandbox", { threadId: "full", sandbox: "off" }, Effect.orDie(inDb(A, Threads.setSandbox("full", "off"))));
  await until("the sandbox there", async () => (await rowOf(C, there)).sandbox === "off");
  // Set while it sleeps: with the next message, before it.
  awayHosts.add(C.name);
  await call("SetThreadEffort", { threadId: "full", effort: "high" }, Effect.orDie(inDb(A, Threads.setEffort("full", "high"))));
  awayHosts.delete(C.name);
  await Effect.runPromise(A.moves.message("full", "with effort"));
  expect((await rowOf(C, there)).effort).toBe("high");
  // A model it does not have: put back, and the message is not sent on the wrong one.
  C.noModels.add("odd");
  await run(A, Threads.setModel("full", "odd", null));
  const count = C.sent.length;
  const refusedAs = await Effect.runPromiseExit(A.moves.message("full", "on odd"));
  expect(Exit.isFailure(refusedAs) && JSON.stringify(refusedAs.cause)).toContain("no-agent");
  expect(C.sent).toHaveLength(count);
  expect(await rowOf(A, "full")).toMatchObject({ model: "m", effort: "high" });

  // Its queue shows here, with this machine's files, and is edited here.
  C.queued.set(there, [{ id: "q1", text: "later", attachments: [{ id: sent.attachments[0]!, kind: "file", mime: "application/octet-stream", size: 1, name: "clip.bin" }], createdAt: "2026-12-01T00:00:00.000Z" }]);
  await until("the queue here", async () => JSON.stringify(A.shown.get("full") ?? "").includes("q1"));
  const taken = await call("TakeQueuedMessage", { threadId: "full", id: "q1" });
  expect(Exit.isSuccess(taken) && taken.value).toMatchObject({ id: "q1", attachments: [{ id: "clip" }] });
  expect(C.asked.filter((a) => a.tag === "TakeQueuedMessage")).toEqual([{ tag: "TakeQueuedMessage", payload: { threadId: there, id: "q1" } }]);
  // A refusal there is this RPC's own refusal here; anything not in the lists runs here.
  const undone = await call("UndoTurn", { threadId: "full", turnId: "t" });
  expect(Exit.isFailure(undone) && JSON.stringify(undone.cause)).toContain("TurnUndoRefused");
  expect(await call("ForkThread", { threadId: "full", turnId: "t" }, Effect.succeed("here"))).toEqual(Exit.succeed("here"));

  // A page made there opens here, under the same id; one changed here is there.
  const project = (await rowOf(C, there)).projectId;
  const page = await run(C, C.artifacts.publish({ threadId: there, projectId: project, html: "<h1>one</h1>", title: "Page" }));
  const has = async (m: Machine, version: number) => {
    const copy = await run(m, m.artifacts.copyOf(page.id, version)).catch(() => null);
    return copy === null ? null : Buffer.from(copy.files[0]!.bytes).toString();
  };
  await until("the page here", async () => (await has(A, 1)) !== null);
  expect(await has(A, 1)).toBe("<h1>one</h1>");
  expect((await run(A, A.artifacts.get(page.id))).artifact).toMatchObject({ threadId: "full", projectId: A.projectId, title: "Page" });
  await run(A, A.artifacts.publish({ threadId: "full", projectId: A.projectId, artifactId: page.id, html: "<h1>two</h1>" }));
  await Effect.runPromise(A.moves.message("full", "look at it"));
  expect(await has(C, 2)).toBe("<h1>two</h1>");

  // Sent again after its answer got lost: said once.
  const before = C.sent.length;
  loseAnswer = true;
  expect(Exit.isFailure(await Effect.runPromiseExit(A.moves.message("full", "only once")))).toBe(true);
  await Effect.runPromise(A.moves.message("full", "only once"));
  expect(C.sent.slice(before).map((s) => s.text)).toEqual(["only once"]);
  // With a key of its own that holds after another message too.
  loseAnswer = true;
  expect(Exit.isFailure(await Effect.runPromiseExit(A.moves.message("full", "keyed", { key: "k1" })))).toBe(true);
  await Effect.runPromise(A.moves.message("full", "in between", { key: "k2" }));
  expect(await Effect.runPromise(A.moves.takeBack("k2"))).toBe(false);
  await Effect.runPromise(A.moves.message("full", "keyed", { key: "k1" }));
  expect(C.sent.slice(before).map((s) => s.text)).toEqual(["only once", "keyed", "in between"]);

  // Left in the queue here: one with a file that is gone stays, and is this machine's to take back; the next goes.
  await Effect.runPromise(A.sql`INSERT INTO queued_messages (id, thread_id, position, text, attachments, actor, actor_is_owner, created_at) VALUES
    ('left-bad', 'full', 0, 'bad file', '[{"id":"nowhere","kind":"file","mime":"text/plain","size":1,"name":"x"}]', NULL, 1, '2026-12-01T00:00:00.000Z'), ('left-ok', 'full', 1, 'left here', '[]', NULL, 1, '2026-12-01T00:00:00.000Z')`);
  await until("the one that can go", async () => C.sent.some((s) => s.text === "left here"));
  expect((await run(A, Queued.list("full"))).map((q) => q.id)).toEqual(["left-bad"]);
  expect(await call("RemoveQueuedMessage", { threadId: "full", id: "left-bad" }, Effect.succeed("here"))).toEqual(Exit.succeed("here"));
  await run(A, Queued.remove("full", "left-bad"));

  // What an app or a comment queues for it goes there; asleep, it is refused, not lost here.
  await Effect.runPromise(A.route.away!("full", "from a comment", []));
  expect(C.sent.at(-1)).toMatchObject({ threadId: there, text: "from a comment" });
  awayHosts.add(C.name);
  const asleep = await call("UndoTurn", { threadId: "full", turnId: "t" });
  expect(Exit.isFailure(asleep) && JSON.stringify(asleep.cause)).toContain("offline");
  awayHosts.delete(C.name);

  // A guest's words queued while it moved never go there as the owner's.
  await Effect.runPromise(A.sql`INSERT INTO queued_messages (id, thread_id, position, text, attachments, actor, actor_is_owner, created_at) VALUES
    ('guest', 'full', 0, 'from a guest', '[]', '{"accountId":"g","name":"Guest","remote":true}', 0, '2026-12-01T00:00:00.000Z'), ('own', 'full', 1, 'own words', '[]', NULL, 1, '2026-12-01T00:00:00.000Z')`);
  await until("the owner's", async () => C.sent.some((s) => s.text === "own words"));
  expect((await run(A, Queued.list("full"))).map((q) => q.id)).toEqual(["guest"]);
  expect(C.sent.some((s) => s.text === "from a guest")).toBe(false);

  // Back here, with a page made while it was on its way, and the link it had.
  await run(C, C.artifacts.setShare(page.id, { shareId: "s1", url: "https://share.test/s1", version: 1, updatedMs: 1, notes: null }));
  const { moveId: back } = await Effect.runPromise(A.moves.bringBack("full"));
  const late = await run(C, C.artifacts.publish({ threadId: there, projectId: project, html: "<h1>late</h1>", title: "Late" }));
  await until("the thread back", async () => (await run(A, Moves.get(back, "in")))?.state === "committed");
  const home = (await run(A, Moves.get(back, "in")))!.threadId!;
  await until("its pages with it", async () => (await run(A, A.artifacts.marks(home))).length === 2);
  expect((await run(A, A.artifacts.marks(home))).map((m) => m.id).sort()).toEqual([page.id, late.id].sort());
  expect((await run(A, A.artifacts.marks(home))).find((m) => m.id === page.id)?.share?.shareId).toBe("s1");
  // The host lets go of the link: its copy may be removed without ending it.
  expect((await run(C, C.artifacts.marks(there))).every((m) => m.share == null)).toBe(true);
}, 60_000);

moveTest("cloud: the side panel's tools of a thread there are asked there, and never wake it", async () => {
  const C = await cloudHost();
  await rootThread("panel");
  const { moveId } = await Effect.runPromise(A.moves.moveTo("panel", `host-${C.name}`, { start: { text: "begin", attachments: [] } }));
  await until("the message there", async () => C.sent.length > 0);
  const there = (await run(C, Moves.get(moveId, "in")))!.threadId!;
  await until("the first look", async () => Moves.awayOf((await run(A, Moves.get(moveId, "out")))!)?.thread !== undefined);
  const call = (tag: string, payload: Record<string, unknown>, here: Effect.Effect<unknown> = Effect.die("ran here")) =>
    Effect.runPromiseExit(A.moves.elsewhere(AftermathRpcs.requests.get(tag) as never, payload, here) as Effect.Effect<unknown, unknown>);
  const valueOf = (exit: Exit.Exit<unknown, unknown>) => {
    if (Exit.isFailure(exit)) throw new Error(JSON.stringify(exit.cause));
    return exit.value;
  };
  const failureOf = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? JSON.stringify(exit.cause) : "answered");
  const lastAsked = () => C.asked.at(-1);
  const mine = { kind: "thread", threadId: "panel" };
  const theirs = { kind: "thread", threadId: there };

  // Its one checkout is the thread itself; its files are asked by the thread's id there.
  expect(valueOf(await call("EditorTargets", { projectId: A.projectId, threadId: "panel" }))).toMatchObject({ current: mine, targets: [{ target: mine }] });
  await call("EditorReadFile", { projectId: A.projectId, target: mine, path: "a.txt" });
  expect(lastAsked()).toMatchObject({ tag: "EditorReadFile", payload: { target: theirs, path: "a.txt" } });
  expect(failureOf(await call("EditorReveal", { projectId: A.projectId, target: mine, path: "a.txt" }))).toContain("another machine");
  expect(valueOf(await call("EditorInspectPaths", { projectId: A.projectId, threadId: "panel", paths: ["a.txt"] }))).toMatchObject([{ openable: false, editorPath: "a.txt" }]);
  expect(lastAsked()).toMatchObject({ payload: { threadId: there } });
  expect(valueOf(await call("ListPorts", { threadId: "panel" }))).toEqual({ ports: [] });
  expect(lastAsked()).toEqual({ tag: "ListPorts", payload: { threadId: there } });
  // This machine's own go on here.
  expect(valueOf(await call("ListPorts", {}, Effect.succeed("here")))).toBe("here");
  expect(valueOf(await call("EditorReadFile", { projectId: A.projectId, target: { kind: "project" }, path: "a.txt" }, Effect.succeed("here")))).toBe("here");
  expect(valueOf(await call("WriteTerminal", { terminalId: "own", data: "x", seq: 1 }, Effect.succeed("here")))).toBe("here");

  // A stream is its handler's to take up there: asked as one call, it would never end there.
  const before = C.asked.length;
  expect(valueOf(await call("EditorWatch", { projectId: A.projectId, target: mine, paths: ["a.txt"] }, Effect.succeed("its handler")))).toBe("its handler");
  expect(C.asked.length).toBe(before);
  let watched: unknown = null;
  streamsOf.set(C.name, (_tag, payload) => ((watched = payload), () => undefined));
  const changes = (await Effect.runPromise(A.moves.watchThere({ projectId: A.projectId, target: mine as never, paths: ["a.txt"] })))!;
  const watching = Effect.runFork(Stream.runDrain(changes as Stream.Stream<unknown, unknown>));
  await until("its changes", async () => watched !== null);
  expect(watched).toMatchObject({ target: theirs, paths: ["a.txt"] });
  await Effect.runPromise(Fiber.interrupt(watching));

  // A terminal there has a name of its own here, and is typed into there.
  const opened = valueOf(await call("OpenTerminal", { projectId: A.projectId, threadId: "panel", cols: 80, rows: 24 })) as { terminalId: string };
  expect(lastAsked()).toEqual({ tag: "OpenTerminal", payload: { threadId: there, cols: 80, rows: 24 } });
  expect(opened).toMatchObject({ terminalId: `away.host-${C.name}.term-1`, projectId: A.projectId, threadId: "panel" });
  valueOf(await call("WriteTerminal", { terminalId: opened.terminalId, data: "ls", seq: 1 }));
  expect(lastAsked()).toMatchObject({ tag: "WriteTerminal", payload: { terminalId: "term-1", data: "ls" } });
  let read: string | null = null;
  streamsOf.set(C.name, (_tag, payload) => ((read = String(payload.terminalId)), () => undefined));
  const output = A.moves.terminalThere("AttachTerminal", opened.terminalId)!;
  const reading = Effect.runFork(Stream.runDrain(output as Stream.Stream<unknown, unknown>));
  await until("its output", async () => read === "term-1");
  await Effect.runPromise(Fiber.interrupt(reading));
  expect(A.moves.terminalThere("AttachTerminal", "own")).toBeNull();

  // Asleep: said at once, typing waits, and nothing here wakes it.
  awayHosts.add(C.name);
  woken.clear();
  expect(failureOf(await call("EditorReadFile", { projectId: A.projectId, target: mine, path: "a.txt" }))).toContain("offline");
  expect(failureOf(await call("OpenTerminal", { projectId: A.projectId, threadId: "panel", cols: 80, rows: 24 }))).toContain("offline");
  expect(failureOf(await call("WriteTerminal", { terminalId: opened.terminalId, data: "x", seq: 2 }))).toContain("TerminalBusy");
  expect(Exit.isSuccess(await call("CloseTerminal", { terminalId: opened.terminalId }))).toBe(true);
  // Its browser tabs keep that machine's session and way out while it sleeps; those of a thread that works here have none.
  expect(await A.moves.browser.route("panel", A.projectId)).toMatchObject({ key: `host-${C.name}` });
  expect(await A.moves.browser.route("works-here", A.projectId)).toBeNull();
  expect(woken.size).toBe(0);
  awayHosts.delete(C.name);
}, 40_000);

moveTest("cloud: a card that must stay sandboxed cannot be let out from the other machine", async () => {
  const C = await cloudHost();
  await rootThread("confined");
  const { moveId } = await Effect.runPromise(A.moves.moveTo("confined", `host-${C.name}`, { start: { text: "begin", attachments: [] } }));
  await until("the message there", async () => C.sent.length > 0);
  const there = Option.getOrThrow(await run(C, Threads.get((await run(C, Moves.get(moveId, "in")))!.threadId!)));
  await run(C, Threads.setSandbox(there.id, "on"));
  await run(C, Cards.insert({ id: "card-confined", projectId: there.projectId, column: "review", rank: "a0", title: "Card", description: "do it", agent: "claude", model: "m", permissionMode: "auto", accountId: "claude-default", keepSandboxed: true } as never));
  await Effect.runPromise(C.sql`UPDATE cards SET thread_id = ${there.id} WHERE id = 'card-confined'`);
  await until("the sandbox here", async () => Option.getOrThrow(await run(A, Threads.get("confined"))).sandbox === "on");
  await run(A, Threads.setSandbox("confined", "off"));
  await Effect.runPromise(A.moves.message("confined", "go on"));
  expect(Option.getOrThrow(await run(C, Threads.get(there.id))).sandbox).toBe("on");
  await until("put back here", async () => Option.getOrThrow(await run(A, Threads.get("confined"))).sandbox === "on");
}, 40_000);

moveTest("cloud: a working thread goes on there with its queue, and comes back once done", async () => {
  const C = await cloudHost();
  const { threadId } = await worktreeChat("night-a");
  A.busy.add(threadId);
  await Effect.runPromise(A.sql`INSERT INTO queued_messages (id, thread_id, position, text, attachments, actor, actor_is_owner, created_at) VALUES ('q-night', ${threadId}, 0, 'then this', '[]', NULL, 1, '2026-12-01T00:00:00.000Z')`);
  const { moveId } = await Effect.runPromise(A.moves.moveTo(threadId, `host-${C.name}`, { running: true, home: true }));
  await until("the messages there", async () => C.sent.length === 2);
  expect(C.sent.map((s) => s.text)).toEqual(["Continue where you left off.", "then this"]);
  const there = (await run(A, Moves.get(moveId, "out")))!.peerThreadId!;
  expect(await Effect.runPromise(A.sql`SELECT id FROM queued_messages WHERE thread_id = ${threadId}`)).toHaveLength(0);
  // It asks: it stays there. Then it is done, with a change.
  C.away.set(there, { state: "asking", line: "Which one?" });
  await until("the question here", async () => Moves.awayOf((await run(A, Moves.get(moveId, "out")))!)?.state === "asking");
  expect(await run(A, Moves.inOf(there))).toBeNull();
  const wt = Option.getOrThrow(await run(C, Worktrees.byThread(there))).path;
  writeFileSync(join(wt, "night.txt"), "made there\n");
  C.away.set(there, { state: "done", line: "All done" });
  await until("the thread back", async () => (await Effect.runPromise(A.sql`SELECT 1 FROM threads WHERE title = 'Chat night-a' AND move_state IS NULL`)).length === 1, 45_000);
  expect(readFileSync(join(cardWorktreePath(realpathSync(A.repo), "night-a"), "night.txt"), "utf8")).toBe("made there\n");
  // The copy that stood for it is archived.
  await until("the copy away", async () => Option.getOrThrow(await run(A, Threads.get(threadId))).archivedAt !== undefined);
}, 70_000);

moveTest("cloud: a queue that was held back arrives held back, and what is queued meanwhile goes after it", async () => {
  const C = await cloudHost();
  const { threadId } = await worktreeChat("held");
  A.busy.add(threadId);
  const queue = (id: string, position: number, text: string) =>
    Effect.runPromise(A.sql`INSERT INTO queued_messages (id, thread_id, position, text, attachments, actor, actor_is_owner, created_at) VALUES (${id}, ${threadId}, ${position}, ${text}, '[]', NULL, 1, '2026-12-01T00:00:00.000Z')`);
  await queue("q-held", 0, "wait with this");
  await Effect.runPromise(A.sql`INSERT INTO queue_pauses (thread_id, reason, at) VALUES (${threadId}, 'failed', '2026-12-01T00:00:00.000Z')`);
  const { moveId } = await Effect.runPromise(A.moves.moveTo(threadId, `host-${C.name}`, { running: true }));
  await until("the bundle", async () => (await run(A, Moves.get(moveId, "out")))?.manifest != null);
  await queue("q-late", 1, "and this too");
  await until("the late message", async () => C.sent.some((s) => s.text === "and this too"));
  expect(C.sent.map((s) => s.text)).toEqual(["Continue where you left off.", "wait with this", "and this too"]);
  const there = (await run(A, Moves.get(moveId, "out")))!.peerThreadId!;
  expect(await run(C, Queued.pauseOf(there))).toEqual({ reason: "failed" });
  expect(await run(A, Queued.list(threadId))).toEqual([]);
}, 40_000);

test("cloud: a host that can't be woken is refused before the thread is touched", async () => {
  const { threadId } = await worktreeChat("no-hours");
  A.busy.add(threadId);
  awayHosts.add("B");
  try {
    const exit = await Effect.runPromiseExit(A.moves.moveTo(threadId, "host-B", { running: true }));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(A.holds.has(threadId)).toBe(false);
    expect(A.busy.has(threadId)).toBe(true);
  } finally {
    awayHosts.delete("B");
    A.busy.delete(threadId);
  }
}, 20_000);

test("cloud: a first message to a host known to sleep waits for it at once, without trying to reach it", async () => {
  await rootThread("to-sleeper");
  awayHosts.add("S");
  // The stand-in's `wake` answers yes for these.
  wakeFails.add("host-S");
  restingHosts.add("host-S");
  dialed.length = 0;
  try {
    const { moveId } = await Effect.runPromise(A.moves.moveTo("to-sleeper", "host-S", { start: { text: "hello", attachments: [] } }));
    expect(woken.has("host-S")).toBe(true);
    // At most the waiting itself has begun to try: the request did not.
    expect(dialed.filter((h) => h === "host-S").length).toBeLessThanOrEqual(1);
    const [views] = await Effect.runPromise(A.moves.watch.pipe(Stream.take(1), Stream.runCollect));
    expect(views!.find((m) => m.moveId === moveId)).toMatchObject({ waits: "host", message: "hello" });
    await Effect.runPromise(A.moves.cancel(moveId));
  } finally {
    awayHosts.delete("S");
    wakeFails.delete("host-S");
    restingHosts.delete("host-S");
  }
}, 10_000);

test("cloud: a message for a host whose wake fails is refused at once, not after the whole wait", async () => {
  const { threadId } = await worktreeChat("wake-fails");
  const moveId = "5a2b3c4d-5e6f-4071-8293-a4b5c6d7e8f9";
  awayHosts.add("W");
  wakeFails.add("host-W");
  await run(A, Moves.insert({ moveId, direction: "out", mode: "push", threadId, sourceThreadId: threadId, threadIds: [threadId], title: "t", peer: { name: "W", hostId: "host-W" }, state: "moving", bytesTotal: 0, manifest: null, start: "{}", follow: true, home: false, now: Date.now() }));
  await run(A, Moves.update(moveId, "out", { state: "done" }, Date.now()));
  const error = await Effect.runPromise(Effect.flip(A.moves.message(threadId, "hello", {})));
  expect(error).toMatchObject({ _tag: "ThreadMoveRefused", reason: "no-wake" });
  // While it wakes, one can be taken back; once, and only one that waits.
  const held = Effect.runPromise(Effect.flip(A.moves.message(threadId, "not this one", { key: "k-held" })));
  expect(await Effect.runPromise(A.moves.takeBack("k-held"))).toBe(true);
  expect(await held).toMatchObject({ _tag: "ThreadMoveRefused", reason: "offline" });
  expect(await Effect.runPromise(A.moves.takeBack("k-held"))).toBe(false);
  await run(A, Moves.update(moveId, "out", { follow: false }, Date.now()));
  awayHosts.delete("W");
  wakeFails.delete("host-W");
}, 10_000);

test("cloud: after a restart a followed thread whose host sleeps is woken for, not waited for", async () => {
  const { threadId } = await worktreeChat("asleep");
  awayHosts.add("Z");
  await run(A, Moves.insert({ moveId: "2a2b3c4d-5e6f-4071-8293-a4b5c6d7e8f9", direction: "out", mode: "push", threadId, sourceThreadId: threadId, threadIds: [threadId], title: "t", peer: { name: "Z", hostId: "host-Z" }, state: "moving", bytesTotal: 0, manifest: null, start: "{}", follow: true, home: true, now: Date.now() - 3_600_000 }));
  await run(A, Moves.update("2a2b3c4d-5e6f-4071-8293-a4b5c6d7e8f9", "out", { state: "done" }, Date.now()));
  // The same data folder, as the app opens it again.
  await reopen(A);
  await until("the wake", async () => woken.has("host-Z"));
  await run(A, Moves.update("2a2b3c4d-5e6f-4071-8293-a4b5c6d7e8f9", "out", { follow: false }, Date.now()));
  awayHosts.delete("Z");
});

test("cloud: a host a person put to sleep is not woken to bring its threads back, nor after a restart", async () => {
  const { threadId } = await worktreeChat("slept");
  awayHosts.add("Y");
  const gone = async (moveId: string, host: string) => {
    await run(A, Moves.insert({ moveId, direction: "out", mode: "push", threadId, sourceThreadId: threadId, threadIds: [threadId], title: "t", peer: { name: host, hostId: `host-${host}` }, state: "moving", bytesTotal: 0, manifest: null, start: "{}", follow: true, home: true, now: Date.now() - 3_600_000 }));
    await run(A, Moves.update(moveId, "out", { state: "done" }, Date.now()));
  };
  const slept = "3a2b3c4d-5e6f-4071-8293-a4b5c6d7e8f9";
  const other = "4a2b3c4d-5e6f-4071-8293-a4b5c6d7e8f9";
  await gone(slept, "Y");
  await gone(other, "X");
  awayHosts.add("X");
  await Effect.runPromise(A.moves.stayOn("host-Y"));
  await reopen(A);
  // The other host's wake says the restart looked at both.
  await until("the other host's wake", async () => woken.has("host-X"));
  await new Promise((r) => setTimeout(r, 300));
  expect(woken.has("host-Y")).toBe(false);
  for (const id of [slept, other]) await run(A, Moves.update(id, "out", { follow: false }, Date.now()));
  awayHosts.delete("X");
  awayHosts.delete("Y");
});

moveTest("cloud: a host too old for it keeps the message here, unsent", async () => {
  oldHosts.add("B");
  try {
    await rootThread("too-old");
    const { moveId } = await Effect.runPromise(A.moves.moveTo("too-old", "host-B", { start: { text: "hello", attachments: [] } }));
    await until("the refusal", async () => (await moveState(A, moveId, "out")) === "aborted");
    expect((await run(A, Moves.get(moveId, "out")))?.error).toBe("host-old");
    await until("the message", async () => (await Effect.runPromise(A.sql`SELECT 1 FROM queue_pauses WHERE thread_id = 'too-old'`)).length === 1);
    expect(A.holds.has("too-old")).toBe(false);
    // A working one goes on here.
    const { threadId } = await worktreeChat("old-night");
    A.busy.add(threadId);
    await Effect.runPromise(A.moves.moveTo(threadId, "host-B", { running: true }));
    await until("it goes on", async () => A.continued.includes(threadId));
    A.busy.delete(threadId);
  } finally {
    oldHosts.delete("B");
  }
});

test("GitHub: this Mac's sign-in goes to its owner's own cloud host only", async () => {
  // `gh` with one sign-in for both sides; what it was given is kept.
  const gh = join(base, "gh");
  const given = join(base, "gh-given");
  writeFileSync(gh, `#!/bin/sh\ncase "$1 $2" in "auth token") echo gho_abcdefghijklmnopqrstuvwxyz ;; "auth login") cat >> ${given} ;; "config get") echo ada ;; esac\n`, { mode: 0o755 });
  vi.stubEnv("AFTERMATH_TEST_GH_BIN", gh);
  vi.stubEnv("HOME", base);
  try {
    const C = await cloudHost();
    const connect = (name: string) => Effect.runPromise(A.moves.github(`host-${name}`, "connect"));
    expect(await connect(C.name)).toEqual({ state: "connected", account: "ada" });
    expect(readFileSync(given, "utf8")).toBe("gho_abcdefghijklmnopqrstuvwxyz\n");
    // A machine that is no managed host does not take it; a team's is not even asked.
    expect(await connect("B")).toMatchObject({ state: "signed-out", failure: "failed" });
    // Not reached: said so, never "not for this host".
    awayHosts.add(C.name);
    expect(await connect(C.name)).toMatchObject({ state: "signed-out", failure: "failed" });
    awayHosts.delete(C.name);
    teamHosts.add(`host-${C.name}`);
    dialed.length = 0;
    expect(await connect(C.name)).toEqual({ state: "unavailable", account: null });
    expect(dialed).toEqual([]);
    expect(readFileSync(given, "utf8")).toBe("gho_abcdefghijklmnopqrstuvwxyz\n");
    // Someone let in who is not the owner.
    const guest = { ...callerFrom("A"), isOwner: false } as RemoteCaller;
    for (const method of ["GET", "POST", "DELETE"]) expect((await Effect.runPromise(C.moves.routes.github(guest, method, { token: "gho_abcdefghijklmnopqrstuvwxyz" }))).status).toBe(404);
  } finally {
    vi.unstubAllEnvs();
  }
});
