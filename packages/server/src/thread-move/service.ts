import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Duplex, Readable } from "node:stream";
import {
  awayTerminal,
  awayTerminalId,
  bundleProblem,
  EventBody,
  MoveNews,
  type MoveStartMessage,
  THREAD_MOVE_PROJECT_PATH,
  MOVE_ID,
  MOVE_REFUSALS,
  type MovePeer,
  type QueuePauseReason,
  type MoveRefusal,
  NotFound,
  ThreadBundleV1,
  THREAD_MOVE_READY_PATH,
  AGENT_SIGN_IN_PATH,
  HOST_GITHUB_PATH,
  HostGithub,
  type RemoteSignInFailure,
  RemoteSignIn,
  type HostAgentSignIn,
  SIGN_IN_AGENTS,
  type SignInAgent,
  ThreadMoveRefused,
  type ThreadMoveView,
  accountSignedIn,
  AftermathRpcs,
  ApprovalAnswer,
  type ChatPathInfo,
  type EditorFileChange,
  EditorRefused,
  type EditorTarget,
  type EditorTargets,
  OwnerOnlySetting,
  TERMINAL_INPUT_QUEUE_MAX_BYTES,
  TerminalBusy,
  type TerminalInfo,
  TerminalNotFound,
  type AttachmentRejected,
  type MoveSettings,
  MoveSettingsPatch,
  MoveSentFile,
  MoveThreadNow,
  type QueuedMessage,
  type Thread,
} from "@aftermath/contracts";
import { Cause, Context, Deferred, Effect, Fiber, FiberMap, Layer, Option, Schedule, Schema, type Scope, Semaphore, Stream, SubscriptionRef } from "effect";
import type { Rpc } from "effect/rpc";
import { SqlClient } from "effect/sql";
import type { AccountServiceShape } from "../accounts/account-service.js";
import type { ChatServiceShape } from "../chat/chat-service.js";
import * as Cards from "../db/cards.js";
import * as Events from "../db/events.js";
import * as Queued from "../db/queued-messages.js";
import * as Moves from "../db/thread-moves.js";
import * as Threads from "../db/threads.js";
import { repoIdentity, repoTips } from "../git/move.js";
import { appendAudit } from "../remote/audit.js";
import type { Elsewhere } from "../remote/access-guard.js";
import { parseGithubRepo } from "../remote/clone-repo.js";
import { type AwayRoutes, makeAwayRoutes } from "../browser/away-routes.js";
import { makeTunnels, serveTunnel } from "../ports/port-tunnel.js";
import { connectLocalPort } from "../ports/local-connect.js";
import { workdirFor } from "../workdir.js";
import { githubHere, parseGithubSignIn, readGithubSignIn, signInToGithub, signOutOfGithub } from "../remote/github-sign-in.js";
import { remoteUsed } from "../remote/remote-stats.js";
import type { RemoteCaller } from "../remote/signing.js";
import { type ArtifactCopies, decodePost, encodeCopy, marksOf, syncArtifacts } from "./artifact-sync.js";
import type { PeerHttp } from "./client.js";
import { abortOut, accountRef, buildOut, claimOut, commitOut, keepUnsent, projectOut, resumedOut, type SourceDeps, type TargetProject } from "./source.js";
import { appendAt, ensureStaging, partPath, removeStaging, sizeOf, stagingDir, verifyPart } from "./staging.js";
import { AUTH_STATUS_TIMEOUT_MS } from "../accounts/account-cli.js";
import { makeAgentSignIn, ptyLogin, type SpawnLogin } from "../accounts/agent-sign-in.js";
import { accountKindOf, accountNamed, hasOwnConfig, loginInConfigDir } from "../accounts/named-account.js";
import { callThere, LOOK_TAGS, NOW_TAGS, sendFiles, SETTING_TAGS, settingsDiff, streamThere, THERE_TAGS, withSettings } from "./there.js";
import { agentSignedIn, dropStagingIn, finalizeIn, findProject, type Imported, importBundle, remapIds, rollbackIn, type TargetDeps } from "./target.js";

/*
 * Thread move (spec 2026-12-07-thread-move-design): both machines' sides of a move.
 * - Pull: this Mac (`continueHere`) takes a paired host's thread: begin there, fetch the parts,
 *   import, commit there; then, after the first completed turn here, tell the host ("resumed").
 * - Push: this Mac (`moveTo`) sends its own thread to a paired host (a VPS is only ever a host):
 *   begin here, upload the parts, the host imports, commit here and there; then poll the host for
 *   "resumed".
 * - The routes (`routes`): what the other machine calls, owner devices only.
 * Transfers resume from the bytes on disk after a drop, with backoff, as long as the link can be
 * made; a restart resumes them at boot.
 */

const decodeManifest = Schema.decodeUnknownOption(ThreadBundleV1);
const decodeWholeNews = Schema.decodeUnknownOption(MoveNews);
/** A newer host may ask in a way this app can't show: then its line alone, so the thread is still followed. */
const decodeNews = (raw: unknown): Option.Option<MoveNews> => {
  const whole = decodeWholeNews(raw);
  const away = (raw as { away?: unknown } | null | undefined)?.away;
  if (Option.isSome(whole) || typeof away !== "object" || away === null) return whole;
  const { asks: _asks, ...rest } = away as Record<string, unknown>;
  return decodeWholeNews({ ...(raw as object), away: rest });
};
const decodeAnswer = Schema.decodeUnknownOption(ApprovalAnswer);
const decodeThread = Schema.decodeUnknownOption(MoveThreadNow);
const decodeSettings = Schema.decodeUnknownOption(MoveSettingsPatch);
const decodeFiles = Schema.decodeUnknownOption(Schema.Array(MoveSentFile));
const settingsOf = (t: Thread): MoveSettings => ({ title: t.title, agent: t.agent, model: t.model, permissionMode: t.permissionMode, sandbox: t.sandbox, ...(t.effort === undefined ? {} : { effort: t.effort }) });
/** Answers of `LOOK_TAGS` kept for while the machine sleeps, the oldest dropped first. */
const LOOKED_MAX = 40;
/** How often a stream from a machine that went away is tried again. */
const STREAM_AGAIN = "3 seconds";
/** Keys of messages kept to tell one sent twice. */
const SAID_MAX = 50;
/** The same words this soon after an answer that never came are that message sent again. */
const UNSURE_MS = 5 * 60_000;
const decodeEvent = Schema.decodeUnknownOption(EventBody);
const decodeRepo = Schema.decodeUnknownOption(ThreadBundleV1.fields.repo);
/** A thread that just went is not looked for on a sleeping host yet. */
const HOST_SETTLE_MS = 10 * 60_000;
/** How long a cloud host clones a project from GitHub before it is sent from the source instead. */
const CLONE_MS = 3 * 60_000;
/** One GitHub did not give is not asked for again this long. */
const CLONE_AGAIN_MS = 10 * 60_000;
const CLONE_POLL_MS = 1_000;
/** The source stops waiting for it (it can be tried twice, with `gh` and without). */
const CLONE_WAIT_MS = 2 * CLONE_MS + 30_000;
const BACKOFF_START_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
const STALE_MS = 24 * 60 * 60_000;
const SWEEP_EVERY_MS = 60 * 60_000;
const RESUMED_POLL_MS = 60_000;
const PUBLISH_EVERY_MS = 250;
/** A move that brought no byte for this long no longer keeps a cloud host awake. */
const RECEIVING_MS = 10 * 60_000;
/** How often a followed thread is asked what it does there: while it works, and otherwise. */
const FOLLOW_WORKING_MS = 2_000;
const FOLLOW_IDLE_MS = 30_000;
/** Events read there at once. */
const FOLLOW_PAGE = 500;
/** A machine whose link is only being made again answers within this. */
const LINK_WAIT = "10 seconds";
/** How long a move that may wait for its host does so (a cloud host starts in one to three minutes). */
const HOST_WAIT = "15 minutes";
/** How long a message waits for a sleeping cloud host it woke: one was measured at almost three minutes. */
const WAKE_WAIT = "6 minutes";
/** How often such a wait asks whether the wake failed. */
const WAKE_CHECK_MS = 10_000;
/** A first message waits longer: for its host to be made, and its agent to be signed in there. */
const START_WAIT = "24 hours";
const START_POLL_MS = 5_000;
/** A host that is starting is tried again this soon (each try waits for its link itself), for as long as a start takes. */
const STARTING_POLL_MS = 1_000;
const STARTING_MS = 10 * 60_000;
/** A sleeping cloud host is woken to bring finished work back at most this often. */
const WAKE_EVERY_MS = 6 * 60 * 60_000;
/** One upload request's bytes (well inside the LAN app's per-request time on a slow link). */
const PUT_SLICE_BYTES = 8 * 1024 * 1024;
/** Answers from the source that are not the part's bytes (and not 404) before a download gives up. */
const SOURCE_REFUSALS_MAX = 10;
/** How often the source asks a target that is still importing (`202`). */
const IMPORT_POLL_MS = 1_000;
/** How many times a push re-uploads parts the target found corrupt before it gives up. */
const REUPLOAD_ROUNDS_MAX = 3;

export interface MoveRouteAnswer {
  readonly status: number;
  readonly body?: unknown;
  /** A part's bytes: `GET /thread-move/out/<id>/<part>`. */
  readonly file?: { readonly path: string; readonly offset: number; readonly length: number };
}

export interface MoveRoutes {
  readonly outBegin: (caller: RemoteCaller, body: unknown) => Effect.Effect<MoveRouteAnswer>;
  /** Pull: the manifest once built (`200`), `202` while it builds, `409 { reason }` once it failed. */
  readonly outStatus: (moveId: string) => Effect.Effect<MoveRouteAnswer>;
  readonly outPart: (moveId: string, part: string, offset: number) => Effect.Effect<MoveRouteAnswer>;
  readonly outCommit: (caller: RemoteCaller, moveId: string, body: unknown) => Effect.Effect<MoveRouteAnswer>;
  readonly outAbort: (caller: RemoteCaller, moveId: string) => Effect.Effect<MoveRouteAnswer>;
  readonly outResumed: (moveId: string) => Effect.Effect<MoveRouteAnswer>;
  readonly inBegin: (caller: RemoteCaller, body: unknown) => Effect.Effect<MoveRouteAnswer>;
  readonly inPut: (moveId: string, part: string, offset: number, body: Readable) => Effect.Effect<MoveRouteAnswer>;
  readonly inImport: (moveId: string) => Effect.Effect<MoveRouteAnswer>;
  readonly inCommit: (caller: RemoteCaller, moveId: string) => Effect.Effect<MoveRouteAnswer>;
  readonly inAbort: (caller: RemoteCaller, moveId: string) => Effect.Effect<MoveRouteAnswer>;
  /** `after`: also what the thread did here since that event (`MoveNews`). */
  readonly inStatus: (moveId: string, after?: number) => Effect.Effect<MoveRouteAnswer>;
  /** What this machine has of a project (`TargetProject`), asked before a push builds its bundle. */
  readonly project: (caller: RemoteCaller, body: unknown) => Effect.Effect<MoveRouteAnswer>;
  /** A message for a thread that came here, written where it came from. */
  readonly inMessage: (caller: RemoteCaller, moveId: string, body: unknown) => Effect.Effect<MoveRouteAnswer>;
  /** A version of one of the thread's artifacts, and one made where it came from (`artifact-sync.ts`). */
  readonly inArtifact: (caller: RemoteCaller, moveId: string, id: string, version: number) => Effect.Effect<MoveRouteAnswer>;
  readonly inArtifactPut: (caller: RemoteCaller, moveId: string, body: unknown) => Effect.Effect<MoveRouteAnswer>;
  /** AFT-644: whether a chat of `agent` can run here, on the account the source calls `account` (null: the default) (`{ signedIn }`), asked before a push claims anything. */
  readonly ready: (caller: RemoteCaller, agent: string, account?: string | null) => Effect.Effect<MoveRouteAnswer>;
  /** AFT-645: the agent's own sign-in here, started by the owner from another machine. */
  readonly signInStart: (caller: RemoteCaller, body: unknown) => Effect.Effect<MoveRouteAnswer>;
  readonly signInGet: (caller: RemoteCaller, id: string) => Effect.Effect<MoveRouteAnswer>;
  readonly signInCode: (caller: RemoteCaller, id: string, body: unknown) => Effect.Effect<MoveRouteAnswer>;
  /** `THREAD_PORT_PATH`, once upgraded: serves this machine's localhost over it. */
  readonly port: (caller: RemoteCaller) => ((raw: Duplex) => void) | null;
  /** A cloud host's GitHub sign-in (`HOST_GITHUB_PATH`). */
  readonly github: (caller: RemoteCaller, method: string, body: unknown) => Effect.Effect<MoveRouteAnswer>;
}

export interface MoveToOptions {
  /** A thread made to run there: its first message. */
  readonly start?: MoveStartMessage;
  /** A working thread: its step ends first, then it goes on there. */
  readonly running?: boolean;
  /** Comes back by itself once it is done there. */
  readonly home?: boolean;
}

export interface MessageExtras {
  readonly attachmentIds?: ReadonlyArray<string>;
  /** Held back in the queue there until then (ISO). */
  readonly sendAt?: string;
  /** The message's own: sent again with it, it is said there once. */
  readonly key?: string;
}

export interface ThreadMoveShape {
  /** Pull: takes a paired host's idle thread; answers once the host froze it. */
  readonly continueHere: (hostId: string, threadId: string) => Effect.Effect<{ readonly moveId: string }, NotFound | ThreadMoveRefused>;
  /** Pull of a thread that was pushed (or pulled) from here: back from the machine it went to. */
  /** Sends a message to a thread that works on another machine. */
  readonly message: (threadId: string, text: string, with_?: MessageExtras) => Effect.Effect<void, NotFound | ThreadMoveRefused | AttachmentRejected>;
  /** Runs one of the owner's calls about such a thread there (`THERE_TAGS`, `LOOK_TAGS`), or here and then there (`SETTING_TAGS`). */
  readonly elsewhere: Elsewhere;
  /** A terminal of another machine, read from there; null: it is one of this machine's. */
  readonly terminalThere: <A>(tag: "AttachTerminal" | "HoldTerminal", terminalId: string) => Stream.Stream<A, TerminalNotFound | OwnerOnlySetting> | null;
  /** The files an Editor has open, watched on the machine their thread works on; null: it works here. */
  readonly watchThere: (payload: { readonly projectId: string; readonly target: EditorTarget; readonly paths: ReadonlyArray<string> }) => Effect.Effect<Stream.Stream<EditorFileChange> | null>;
  /** How the browser tabs of a thread that works on another machine reach anything. */
  readonly browser: AwayRoutes;
  /** Takes back a message by its key; false: too late, it went. */
  readonly takeBack: (key: string) => Effect.Effect<boolean>;
  /** Stops what it does there. */
  readonly stop: (threadId: string) => Effect.Effect<void, NotFound | ThreadMoveRefused>;
  /** Answers what the thread asks there. */
  readonly answer: (threadId: string, answer: ApprovalAnswer) => Effect.Effect<void, NotFound | ThreadMoveRefused>;
  readonly bringBack: (threadId: string, running?: boolean) => Effect.Effect<{ readonly moveId: string }, NotFound | ThreadMoveRefused>;
  /** Push: sends this machine's idle thread to a paired host; answers once it is frozen here. */
  readonly moveTo: (threadId: string, hostId: string, options?: MoveToOptions) => Effect.Effect<{ readonly moveId: string }, NotFound | ThreadMoveRefused>;
  /** `fromHost`: a host's window may cancel only this Mac's moves from that host. */
  readonly cancel: (moveId: string, fromHost?: string) => Effect.Effect<void, NotFound>;
  readonly watch: Stream.Stream<ReadonlyArray<ThreadMoveView>>;
  readonly routes: MoveRoutes;
  /** A thread is on its way in, or another machine fetches one from here: a cloud host counts as in use until it is done. */
  readonly receiving: Effect.Effect<boolean>;
  /** A person put this host to sleep: its threads stay there, or bringing one back would wake it. */
  readonly stayOn: (hostId: string) => Effect.Effect<void>;
  /** AFT-645: a paired host's agent sign-in, from here (a failure to reach it is a `failed` state). `threadId`: the account this chat would arrive on, not the default one. */
  readonly startSignIn: (hostId: string, agent: SignInAgent, of?: { readonly threadId?: string; readonly another?: boolean; readonly account?: string }) => Effect.Effect<RemoteSignIn, NotFound>;
  readonly getSignIn: (hostId: string, signInId: string) => Effect.Effect<RemoteSignIn, NotFound>;
  readonly sendSignInCode: (hostId: string, signInId: string, code: string) => Effect.Effect<RemoteSignIn, NotFound>;
  /** GitHub on the owner's own cloud host: how it is, with this Mac's sign-in, or without one. */
  readonly github: (hostId: string, what: "get" | "connect" | "disconnect") => Effect.Effect<HostGithub, NotFound>;
  readonly agentSignIns: (hostId: string) => Effect.Effect<ReadonlyArray<HostAgentSignIn>, NotFound>;
}

export class ThreadMoveService extends Context.Service<ThreadMoveService, ThreadMoveShape>()("aftermath/ThreadMoveService") {}

export interface ThreadMoveConfig {
  readonly dataDir: string;
  readonly attachmentsDir: string;
  readonly chat: ChatServiceShape;
  readonly accounts: AccountServiceShape;
  readonly me: () => MovePeer;
  /** The HTTP to a paired host, once its link is online; `null` when offline; NotFound when not paired. */
  readonly peer: (hostId: string) => Effect.Effect<PeerHttp | null, NotFound>;
  readonly cardBusy: (cardId: string) => boolean;
  readonly boardChanged: (projectId: string) => Effect.Effect<void>;
  readonly now?: () => number;
  /** AFT-645: how this machine runs an agent's login (tests: a stand-in); default the CLI's own in a PTY. */
  readonly spawnLogin?: SpawnLogin;
  /** An Aftermath Cloud host: an agent CLI that is missing is installed by its sign-in. */
  readonly managed?: boolean;
  /** There too: where a project it does not have yet is made. */
  readonly projectsFolder?: () => Promise<string>;
  /** A cloud host: clones a GitHub repository into that folder; its path. */
  readonly clone?: (repo: string, timeoutMs: number) => Promise<string>;
  /** Whether a machine is a cloud host of this account alone: only that one is given its GitHub sign-in. */
  readonly ownCloud?: (hostId: string) => Effect.Effect<boolean>;
  /** Wakes a cloud host that sleeps; whether it did. */
  readonly wake?: (hostId: string) => Effect.Effect<boolean>;
  /** Whether a cloud host is known not to run: it is woken at once, without trying to reach it first. */
  readonly resting?: (hostId: string) => Effect.Effect<boolean>;
  /** Whether a cloud host that was woken did not start: waiting for it is over. */
  readonly wakeFailed?: (hostId: string) => Effect.Effect<boolean>;
  /** Tests: how often it is asked. */
  readonly wakeCheckMs?: number;
  /** A machine's name, one this one is not connected to yet too (a cloud host that is starting); null: not one of the person's. */
  readonly hostName?: (hostId: string) => Effect.Effect<string | null>;
  /** The artifacts store, kept level with the machine a thread works on. */
  readonly artifacts?: ArtifactCopies;
  /** A turn that ended on the machine its thread works on. */
  readonly turnEnded?: (turn: { readonly threadId: string; readonly turnId: string; readonly outcome: "completed" | "failed" | "interrupted" }) => Effect.Effect<void>;
}

const isSignInAgent = (v: unknown): v is SignInAgent => typeof v === "string" && (SIGN_IN_AGENTS as ReadonlyArray<string>).includes(v);
const refused = (reason: MoveRefusal) => new ThreadMoveRefused({ reason });
const isRefusal = (v: unknown): v is MoveRefusal => typeof v === "string" && (MOVE_REFUSALS as ReadonlyArray<string>).includes(v);
const reasonOf = (body: unknown): MoveRefusal => {
  const r = typeof body === "object" && body !== null ? (body as { reason?: unknown }).reason : undefined;
  return isRefusal(r) ? r : "refused";
};
/** How long a move waits to hear whether the agent is signed in there: a little over the CLI check's own limit. */
const READY_WAIT = `${AUTH_STATUS_TIMEOUT_MS + 2_000} millis` as const;
const sleep = (ms: number) => Effect.sleep(`${ms} millis`);

export const makeThreadMove = (config: ThreadMoveConfig) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const withSql = Effect.provideService(SqlClient.SqlClient, sql);
    const now = config.now ?? Date.now;
    const signIn = makeAgentSignIn({
      spawnLogin: config.spawnLogin ?? ptyLogin(config.accounts, config.managed),
      // Re-read the account, so the move's readiness check sees the new login.
      afterDone: (agent, account) => accountNamed(config.accounts, agent, account).pipe(Effect.flatMap((a) => config.accounts.checkLogin(a.id)), Effect.ignore),
      ownConfig: (agent, account) => hasOwnConfig(config.accounts, agent, account),
    });
    /** An account for one more login: one an earlier sign-in left without any, else a new one. Null: none can be made. */
    const anotherAccount = (agent: SignInAgent) =>
      Effect.gen(function* () {
        const kind = accountKindOf(agent);
        const all = (yield* config.accounts.list()).filter((a) => a.kind === kind);
        const unused = all.find((a) => a.managed && !a.isDefault && a.apiKey !== true && !accountSignedIn(a));
        if (unused !== undefined) return unused;
        const taken = new Set(all.map((a) => a.name.toLowerCase()));
        let n = 2;
        while (taken.has(`account ${n}`)) n += 1;
        return yield* config.accounts.create({ kind, name: `Account ${n}`, shareSetup: true }).pipe(Effect.orElseSucceed(() => null));
      });
    const runners = yield* FiberMap.make<string>();
    const tunnels = yield* Effect.acquireRelease(Effect.sync(makeTunnels), (t) => Effect.sync(t.close));
    const views = yield* SubscriptionRef.make<ReadonlyArray<ThreadMoveView>>([]);
    /** What a thread made to run elsewhere waits for (`ThreadMoveView.waits`). */
    const waiting = new Map<string, "host" | "agent">();
    /** Bytes moved so far per move (memory; the row is written at the end of each part). */
    const progress = new Map<string, number>();
    /** Target: moves whose import runs now (one per move). */
    const importing = new Set<string>();
    /** Target: what is staged after an import found a corrupt part (told to the source's next import request). */
    const badParts = new Map<string, Record<string, number>>();
    const sourceDeps: SourceDeps = {
      sql,
      chat: config.chat,
      accounts: config.accounts,
      dataDir: config.dataDir,
      me: config.me,
      cardBusy: config.cardBusy,
      boardChanged: config.boardChanged,
    };
    const targetDeps: TargetDeps = {
      sql,
      chat: config.chat,
      accounts: config.accounts,
      dataDir: config.dataDir,
      attachmentsDir: config.attachmentsDir,
      me: config.me,
      boardChanged: config.boardChanged,
      ...(config.managed === true && config.projectsFolder !== undefined ? { projectsFolder: config.projectsFolder } : {}),
    };
    /** Repositories being cloned from GitHub here, and when one it did not give was asked for. */
    const clones = new Map<string, "running" | number>();
    /**
     * Whether a cloud host is getting this project from GitHub, started here when it can be. Nothing is
     * signed in for it: one GitHub does not give, or that is not the same history, comes from the source.
     */
    const cloningOf = (repo: ThreadBundleV1["repo"]) =>
      Effect.gen(function* () {
        const { clone } = config;
        const github = repo.originUrl === null ? null : parseGithubRepo(repo.originUrl);
        if (targetDeps.projectsFolder === undefined || clone === undefined || github === null) return false;
        const name = `${github.owner}/${github.name}`;
        const key = name.toLowerCase();
        const was = clones.get(key);
        if (was === "running") return true;
        if (was !== undefined && now() - was < CLONE_AGAIN_MS) return false;
        clones.set(key, "running");
        const get = Effect.gen(function* () {
          const path = yield* tryPromise(() => clone(name, CLONE_MS));
          yield* repoIdentity(path).pipe(
            Effect.filterOrFail((id) => id.rootCommits.some((c) => repo.rootCommits.includes(c)), () => "other" as const),
            Effect.andThen(config.chat.addProject(path)),
            Effect.onError(() => Effect.promise(() => rm(path, { recursive: true, force: true }).catch(() => undefined))),
          );
        }).pipe(
          Effect.exit,
          Effect.flatMap((done) => Effect.sync(() => void (done._tag === "Success" ? clones.delete(key) : clones.set(key, now())))),
        );
        yield* FiberMap.run(runners, `clone:${key}`, get);
        return true;
      });
    const lookLocks = new Map<string, Semaphore.Semaphore>();
    const lookLock = (moveId: string) => {
      let lock = lookLocks.get(moveId);
      if (lock === undefined) lookLocks.set(moveId, (lock = Semaphore.makeUnsafe(1)));
      return lock;
    };
    /** What each thread's row here was last told of there (`showThere`). */
    const shownThere = new Map<string, string>();
    /** `LOOK_TAGS` answers, by thread and call: the event they were read at, and the answer. */
    const looked = new Map<string, { readonly seq: number; readonly value: unknown }>();
    const forgetLooked = (moveId: string): void => {
      for (const key of [...looked.keys()]) if (key.startsWith(`${moveId} `)) looked.delete(key);
    };
    /** Messages queued here that the other machine won't take: not tried again until this one restarts. */
    const stuck = new Set<string>();
    /** When each host was last woken for its finished work. */
    const wokenAt = new Map<string, number>();
    /** When a thread working elsewhere was last told something: what it does with it is looked for soon. */
    const toldAt = new Map<string, number>();
    const wake = (hostId: string) => (config.wake ?? (() => Effect.succeed(false)))(hostId);

    // ---- views ------------------------------------------------------------------------------
    let publishQueued = false;
    const publishNow = Effect.gen(function* () {
      publishQueued = false;
      const rows = yield* Moves.list().pipe(withSql);
      const list = rows.map((r) => {
        const v = Moves.toView(r);
        const live = progress.get(`${r.direction}:${r.moveId}`);
        const waits = r.direction === "out" && r.state === "moving" ? waiting.get(r.moveId) : undefined;
        if (waits !== undefined) return { ...v, waits };
        return live === undefined ? v : { ...v, bytesDone: Math.max(v.bytesDone, live), state: v.state === "preparing" && live > 0 ? ("transferring" as const) : v.state };
      });
      yield* SubscriptionRef.set(views, list);
    });
    const publish = publishNow.pipe(Effect.catchCause(() => Effect.void));
    /** Progress: at most one publish per `PUBLISH_EVERY_MS`. */
    const publishSoon = Effect.suspend(() => {
      if (publishQueued) return Effect.void;
      publishQueued = true;
      return sleep(PUBLISH_EVERY_MS).pipe(Effect.andThen(publish), Effect.forkDetach, Effect.asVoid);
    });

    const audit = (kind: "move-begin" | "move-commit" | "move-abort", caller: RemoteCaller | null, detail: Record<string, unknown>) =>
      appendAudit(kind, caller?.accountId ?? null, caller?.deviceId ?? null, detail).pipe(withSql);

    const loadManifest = (row: Moves.MoveRow | null): ThreadBundleV1 | null => {
      if (row?.manifest == null) return null;
      try {
        return Option.getOrNull(decodeManifest(JSON.parse(row.manifest)));
      } catch {
        return null;
      }
    };

    /** Retries `attempt` with backoff while it answers `retry`; stops on `done`. */
    const withBackoff = <A>(attempt: Effect.Effect<{ readonly done: true; readonly value: A } | { readonly done: false }>) =>
      Effect.gen(function* () {
        let wait = BACKOFF_START_MS;
        for (;;) {
          const r = yield* attempt;
          if (r.done) return r.value;
          yield* sleep(wait);
          wait = Math.min(wait * 2, BACKOFF_MAX_MS);
        }
      });

    /** The peer's HTTP, waiting (with backoff) while the link is down; fails when unpaired. */
    const peerOf = (hostId: string, maxWaitMs = BACKOFF_MAX_MS): Effect.Effect<PeerHttp, NotFound, Scope.Scope> =>
      Effect.acquireRelease(
        Effect.gen(function* () {
          let wait = BACKOFF_START_MS;
          for (;;) {
            const p = yield* config.peer(hostId);
            if (p !== null) return p;
            yield* sleep(wait);
            wait = Math.min(wait * 2, maxWaitMs);
          }
        }),
        (p) => Effect.sync(p.release),
        // Else a wait with a limit would never end.
        { interruptible: true },
      );

    /** The peer's HTTP if it answers now; null at once for a cloud host known to be asleep. */
    const peerNow = (hostId: string) =>
      Effect.flatMap(config.resting?.(hostId) ?? Effect.succeed(false), (resting) => (resting ? Effect.succeed(null) : config.peer(hostId)));

    const tryPromise = <A>(f: () => Promise<A>): Effect.Effect<A, "transport"> => Effect.tryPromise({ try: f, catch: () => "transport" as const });

    // ---- target: fetching (pull) -------------------------------------------------------------
    const fetchParts = (moveId: string, manifest: ThreadBundleV1, peer: PeerHttp) =>
      Effect.gen(function* () {
        const staging = stagingDir(config.dataDir, "in", moveId);
        let done = 0;
        for (const part of manifest.parts) {
          const path = partPath(staging, part.name);
          if (part.size === 0) yield* Effect.promise(() => writeFile(path, "", { mode: 0o600 }));
          let refetched = false;
          let wait = BACKOFF_START_MS;
          /** The source answered, but not with the bytes (5xx, …): it gives up after a while; a dropped connection never does. */
          let refusals = 0;
          for (;;) {
            const have = yield* Effect.promise(() => sizeOf(path));
            progress.set(`in:${moveId}`, done + have);
            if (have < part.size) {
              const status = yield* tryPromise(() =>
                peer.download(`/thread-move/out/${moveId}/${part.name}?offset=${have}`, async (res) => {
                  await appendAt(path, have, part.size, res, (n) => {
                    progress.set(`in:${moveId}`, (progress.get(`in:${moveId}`) ?? 0) + n);
                    Effect.runFork(publishSoon);
                  });
                }),
              ).pipe(Effect.orElseSucceed(() => 0));
              if (status === 404) return yield* Effect.fail(refused("refused"));
              // Progress only when bytes came: a 200 whose stream ended before any (a reset straight
              // after the headers) backs off like a dropped connection, never a tight loop.
              if (status === 200 && (yield* Effect.promise(() => sizeOf(path))) > have) {
                wait = BACKOFF_START_MS;
                refusals = 0;
                continue;
              }
              if (status === 200) {
                yield* sleep(wait);
                wait = Math.min(wait * 2, BACKOFF_MAX_MS);
                continue;
              }
              if (status !== 0 && ++refusals >= SOURCE_REFUSALS_MAX) return yield* Effect.fail(refused("refused"));
              yield* sleep(wait);
              wait = Math.min(wait * 2, BACKOFF_MAX_MS);
              continue;
            }
            const verdict = yield* Effect.promise(() => verifyPart(path, part.size, part.sha256));
            if (verdict === "ok") break;
            if (refetched) return yield* Effect.fail(refused("refused"));
            refetched = true;
          }
          done += part.size;
          yield* Moves.update(moveId, "in", { bytesDone: done }, now()).pipe(withSql);
        }
      });

    const importedOf = (row: Moves.MoveRow | null): Imported | null => {
      try {
        return row?.imported == null ? null : (JSON.parse(row.imported) as Imported);
      } catch {
        return null;
      }
    };

    const failIn = (moveId: string, reason: MoveRefusal) =>
      Effect.gen(function* () {
        yield* Moves.update(moveId, "in", { state: "failed", error: reason }, now()).pipe(withSql);
        yield* dropStagingIn(config.dataDir, moveId);
        progress.delete(`in:${moveId}`);
        yield* publish;
      });

    /** Target: the import's own row update, written in the import's transaction (`importBundle`). */
    const recordImported = (moveId: string) => (imported: Imported) =>
      Moves.update(moveId, "in", { state: "imported", imported: JSON.stringify(imported), threadId: imported.rootThreadId, start: imported.start === undefined ? null : JSON.stringify(imported.start) }, now());

    /** Target: the thread is this machine's: it is sent what came with it. Kept in its queue when it cannot go. */
    const deliverStart = (moveId: string) =>
      Effect.gen(function* () {
        const row = yield* Moves.get(moveId, "in");
        if (row === null || row.state !== "committed" || row.start === null || row.threadId === null) return;
        const threadId = row.threadId;
        const messages = JSON.parse(row.start) as ReadonlyArray<MoveStartMessage>;
        // Sent just before this machine went down: never twice.
        const after = importedOf(row)?.startSeq ?? 0;
        const begun = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM messages WHERE thread_id = ${threadId} AND seq > ${after} AND type = 'user-message'`;
        if ((begun[0]?.n ?? 0) === 0 && (yield* Queued.list(threadId)).length === 0) {
          const pause = importedOf(row)?.startPause;
          const [first, ...rest] = messages.slice(0, pause?.from);
          const sent = first === undefined ? true : yield* config.chat.sendMessage(threadId, first.text, first.attachments).pipe(Effect.as(true), Effect.orElseSucceed(() => false));
          if (!sent) yield* keepUnsent(threadId, messages);
          else {
            // Held back as they were there, before the first of them is in the queue.
            if (pause !== undefined) yield* Queued.pause(threadId, pause.until === undefined ? { reason: (pause.reason ?? "unsent") as QueuePauseReason } : { until: pause.until });
            for (const m of [...rest, ...(pause === undefined ? [] : messages.slice(pause.from))]) yield* config.chat.queueMessage(threadId, m.text, m.attachments).pipe(Effect.ignore);
          }
        }
        yield* Moves.update(moveId, "in", { start: null }, now());
        yield* config.chat.workspaceChanged;
      }).pipe(withSql, Effect.catchCause(() => Effect.void));

    /**
     * Pull: polls the source for the manifest (`202` while it builds); stores it once valid. Null
     * when the move ended (refused, aborted there, or a manifest that fails the checks).
     */
    const awaitManifest = (moveId: string, peer: PeerHttp) =>
      Effect.gen(function* () {
        let wait = BACKOFF_START_MS;
        for (;;) {
          const r = yield* tryPromise(() => peer.json("GET", `/thread-move/out/${moveId}`)).pipe(Effect.option);
          if (Option.isSome(r) && r.value.status === 202) {
            yield* sleep(IMPORT_POLL_MS);
            wait = BACKOFF_START_MS;
            continue;
          }
          if (Option.isSome(r) && r.value.status === 409) {
            yield* failIn(moveId, reasonOf(r.value.body));
            return null;
          }
          if (Option.isSome(r) && r.value.status === 404) {
            yield* failIn(moveId, "refused");
            return null;
          }
          if (Option.isSome(r) && r.value.status === 200) {
            const manifest = Option.getOrNull(decodeManifest(r.value.body));
            if (manifest === null || manifest.moveId !== moveId || bundleProblem(manifest) !== null) {
              yield* tryPromise(() => peer.json("POST", `/thread-move/out/${moveId}/abort`)).pipe(Effect.ignore);
              yield* failIn(moveId, "refused");
              return null;
            }
            yield* Effect.promise(() => writeFile(join(stagingDir(config.dataDir, "in", moveId), "manifest.json"), JSON.stringify(manifest), { mode: 0o600 }));
            yield* Moves.update(moveId, "in", { manifest: JSON.stringify(manifest), bytesTotal: manifest.parts.reduce((n, x) => n + x.size, 0), title: manifest.threads[0]!.title }, now()).pipe(withSql);
            yield* publish;
            return manifest;
          }
          yield* sleep(wait);
          wait = Math.min(wait * 2, BACKOFF_MAX_MS);
        }
      });

    /** Pull, on this Mac: fetch → import → commit there → usable here. Resumable from its row. */
    const runPull = (moveId: string, hostId: string): Effect.Effect<void> =>
      Effect.scoped(
        Effect.gen(function* () {
          const first = yield* Moves.get(moveId, "in").pipe(withSql);
          if (first === null) return;
          const peer = yield* peerOf(hostId);
          // The source builds the bundle on its own fiber: ask for the manifest until it is ready.
          if (first.state === "fetching" && first.manifest === null) {
            const ready = yield* awaitManifest(moveId, peer);
            if (ready === null) return;
          }
          const row = yield* Moves.get(moveId, "in").pipe(withSql);
          const manifest = loadManifest(row);
          if (row === null || manifest === null) return;
          if (row.state === "fetching") {
            const fetched = yield* fetchParts(moveId, manifest, peer).pipe(Effect.result);
            if (fetched._tag === "Failure") {
              yield* tryPromise(() => peer.json("POST", `/thread-move/out/${moveId}/abort`)).pipe(Effect.ignore);
              return yield* failIn(moveId, fetched.failure.reason);
            }
            const imported = yield* importBundle(targetDeps, manifest, recordImported(moveId)).pipe(Effect.result);
            if (imported._tag === "Failure") {
              yield* tryPromise(() => peer.json("POST", `/thread-move/out/${moveId}/abort`)).pipe(Effect.ignore);
              yield* audit("move-abort", null, { moveId, reason: imported.failure.reason });
              return yield* failIn(moveId, imported.failure.reason);
            }
            yield* publish;
          }
          const current = yield* Moves.get(moveId, "in").pipe(withSql);
          const imported = importedOf(current);
          if (current?.state !== "imported" || imported === null) return;
          // Commit at the source. Only the source's own definite "no such move" (404: it aborted)
          // lets this side roll back; any other answer (no answer, a 5xx) may follow a commit that
          // happened there, so it is retried, however long that takes. The thread stays `arriving`.
          const answer = yield* withBackoff(
            tryPromise(() => peer.json("POST", `/thread-move/out/${moveId}/commit`, { target: config.me(), threadId: imported.rootThreadId })).pipe(
              Effect.map((r) => (r.status === 204 || r.status === 404 ? { done: true as const, value: r.status } : { done: false as const })),
              Effect.orElseSucceed(() => ({ done: false as const })),
            ),
          );
          // The stale sweep may have kept the import meanwhile: then nothing here changes.
          if ((yield* Moves.get(moveId, "in").pipe(withSql))?.state !== "imported") return;
          if (answer !== 204) {
            yield* rollbackIn(targetDeps, imported);
            yield* Moves.update(moveId, "in", { state: "aborted", error: "refused" }, now()).pipe(withSql);
            yield* dropStagingIn(config.dataDir, moveId);
            return yield* publish;
          }
          yield* finalizeIn(targetDeps, imported);
          yield* Moves.update(moveId, "in", { state: "committed", error: null }, now()).pipe(withSql);
          yield* deliverStart(moveId);
          yield* leaveCopy(manifest.threads[0]!.id, imported.rootThreadId);
          yield* audit("move-commit", null, { moveId, from: manifest.source.name });
          yield* dropStagingIn(config.dataDir, moveId);
          progress.delete(`in:${moveId}`);
          yield* publish;
        }),
      ).pipe(Effect.catchCause(() => Effect.void));

    const continueHere: ThreadMoveShape["continueHere"] = (hostId, threadId) => pullFrom(hostId, threadId, Effect.void);

    /** Its links are this machine's again: the other one lets go of them, so removing its copy never ends one. */
    const forgetShares = (moveId: string, hostId: string, threadId: string | null) =>
      Effect.scoped(
        Effect.gen(function* () {
          const shared = config.artifacts === undefined || threadId === null ? [] : (yield* config.artifacts.marks(threadId)).filter((m) => m.share != null);
          const p = shared.length === 0 ? null : yield* config.peer(hostId);
          if (p === null) return;
          yield* Effect.addFinalizer(() => Effect.sync(p.release));
          for (const { id } of shared) yield* tryPromise(() => p.json("POST", `/thread-move/in/${moveId}/artifact`, { id, share: null })).pipe(Effect.timeout("30 seconds"), Effect.ignore);
        }),
      ).pipe(Effect.ignore);

    /**
     * A followed thread is back (`peerThreadId`: its id there): the copy that stood for it here goes
     * to the archive, so the list never shows both.
     */
    const leaveCopy = (peerThreadId: string, backAs: string) =>
      Effect.gen(function* () {
        const row = (yield* Moves.list()).find((r) => r.direction === "out" && r.follow && r.peerThreadId === peerThreadId && (r.state === "committed" || r.state === "done"));
        if (row === undefined) return;
        // What it still made while the thread was on its way.
        for (let tries = 0; tries < 3 && row.peerHostId !== null; tries++) {
          if ((yield* lookAway(row.moveId, row.peerHostId)) !== null) break;
          yield* sleep(BACKOFF_START_MS);
        }
        yield* Moves.update(row.moveId, "out", { follow: false }, now());
        yield* FiberMap.remove(runners, `follow:${row.moveId}`);
        if (row.threadId !== null) {
          yield* Threads.setArchived(row.threadId, true);
          // What it made is the thread's that goes on.
          yield* sql`UPDATE artifacts SET thread_id = ${backAs} WHERE thread_id = ${row.threadId}`;
          yield* showThere(row.threadId, undefined);
        }
        yield* config.chat.workspaceChanged;
        // Only once nothing looks there any more: a look would take the links from here too.
        if (row.peerHostId !== null) yield* forgetShares(row.moveId, row.peerHostId, backAs);
      }).pipe(withSql, Effect.ignore);

    /** `running`: what it is doing there is cut at its next step and goes on here. */
    const bringBack: ThreadMoveShape["bringBack"] = (threadId, running = true) =>
      Effect.gen(function* () {
        const gone = yield* Moves.goneOutOf(threadId).pipe(withSql);
        if (gone === null || gone.peerHostId === null || gone.peerThreadId === null) return yield* Effect.fail(new NotFound({ what: "thread", id: threadId }));
        const hostId = gone.peerHostId;
        // Awake first: its last pages and drawings, and what was set here, are level before it goes.
        yield* Effect.scoped(awakePeer(hostId).pipe(Effect.andThen(lookAway(gone.moveId, hostId))));
        // The worktree kept here until the other machine's first turn would hold the branch's name:
        // everything in it is there, so it goes now, as it does after that turn.
        return yield* pullFrom(gone.peerHostId, gone.peerThreadId, resumedOut(sourceDeps, gone.moveId).pipe(Effect.asVoid), running);
      });

    /** `begun`: run once the other machine froze the thread, before its parts are fetched and imported. */
    const pullFrom = (hostId: string, threadId: string, begun: Effect.Effect<void>, running = false) =>
      Effect.scoped(
        Effect.gen(function* () {
          const peer = yield* awakePeer(hostId);
          const answer = yield* tryPromise(() => peer.json("POST", "/thread-move/out", { threadId, ...(running ? { running: true } : {}) })).pipe(Effect.mapError(() => refused("offline")));
          if (answer.status === 409) return yield* Effect.fail(refused(reasonOf(answer.body)));
          // `202`: the source froze the thread and builds its bundle; the runner asks for it.
          if (answer.status !== 202) return yield* Effect.fail(refused(answer.status === 404 ? "refused" : "failed"));
          const started = answer.body as { moveId?: unknown; title?: unknown; threadId?: unknown } | null;
          const moveId = typeof started?.moveId === "string" && MOVE_ID.test(started.moveId) ? started.moveId : null;
          if (moveId === null) return yield* Effect.fail(refused("refused"));
          const existing = yield* Moves.get(moveId, "in").pipe(withSql);
          if (existing === null) {
            yield* Effect.promise(() => ensureStaging(stagingDir(config.dataDir, "in", moveId)));
            yield* Moves.insert({
              moveId,
              direction: "in",
              mode: "pull",
              threadId: null,
              sourceThreadId: typeof started?.threadId === "string" ? started.threadId : threadId,
              title: typeof started?.title === "string" ? started.title.slice(0, 500) : "",
              peer: { name: peer.name, hostId },
              state: "fetching",
              bytesTotal: 0,
              manifest: null,
              now: now(),
            }).pipe(withSql);
            yield* audit("move-begin", null, { moveId, from: peer.name });
          }
          yield* begun;
          yield* FiberMap.run(runners, `in:${moveId}`, runPull(moveId, hostId), { onlyIfMissing: true });
          yield* publish;
          return { moveId };
        }),
      );

    // ---- source: pushing ----------------------------------------------------------------------
    /**
     * Push: the target hears the source's abort until it answers (204, or 404: it has no such move).
     * It may hold an import, frozen `arriving`: an abort lost on a dropped link would leave the
     * thread there for a day and then keep it, a second writable copy. The row's `peerAbort` stays
     * set until then, so a restart or the sweep tells it again. Unpaired: there is no one to tell.
     */
    const tellAbort = (moveId: string, hostId: string): Effect.Effect<void> =>
      Effect.scoped(
        Effect.gen(function* () {
          const p = yield* peerOf(hostId);
          yield* withBackoff(
            tryPromise(() => p.json("POST", `/thread-move/in/${moveId}/abort`)).pipe(
              Effect.map((r) => (r.status === 204 || r.status === 404 ? { done: true as const, value: undefined } : { done: false as const })),
              Effect.orElseSucceed(() => ({ done: false as const })),
            ),
          );
        }),
      ).pipe(
        Effect.catchTag("NotFound", () => Effect.void),
        Effect.andThen(Moves.update(moveId, "out", { peerAbort: false }, now()).pipe(withSql)),
        Effect.catchCause(() => Effect.void),
      );
    const abortPeer = (moveId: string, hostId: string) =>
      Moves.update(moveId, "out", { peerAbort: true }, now()).pipe(
        withSql,
        Effect.andThen(FiberMap.run(runners, `abort:${moveId}`, tellAbort(moveId, hostId), { onlyIfMissing: true })),
        Effect.asVoid,
      );

    /** What the target has of the thread's project; undefined: it is too old to say (then only an idle thread goes). */
    const askProject = (threadId: string | null, working: boolean, peer: PeerHttp) =>
      Effect.gen(function* () {
        if (threadId === null) return yield* Effect.fail(refused("failed"));
        if (working) {
          if (yield* signedOutThere(peer, threadId)) return yield* Effect.fail(refused("agent-signed-out"));
        }
        const repo = yield* projectOut(sourceDeps, threadId);
        const giveUpAt = now() + CLONE_WAIT_MS;
        const ask = withBackoff<{ readonly status: number; readonly body: unknown }>(
          // `clone`: a cloud host without the project gets it from GitHub itself when it can.
          tryPromise(() => peer.json("POST", THREAD_MOVE_PROJECT_PATH, now() < giveUpAt ? { ...repo, clone: true } : repo)).pipe(
            Effect.map((r) => (r.status === 200 || r.status === 404 ? { done: true as const, value: r } : { done: false as const })),
            Effect.orElseSucceed(() => ({ done: false as const })),
          ),
        );
        let answer = yield* ask;
        while (answer.status === 200 && (answer.body as { cloning?: unknown } | null)?.cloning === true) {
          yield* sleep(CLONE_POLL_MS);
          answer = yield* ask;
        }
        if (answer.status === 404) {
          if (working) return yield* Effect.fail(refused("host-old"));
          return undefined;
        }
        const body = answer.body as { known?: unknown; make?: unknown; tips?: unknown } | null;
        const target: TargetProject = {
          known: body?.known === true,
          make: body?.make === true,
          tips: Array.isArray(body?.tips) ? body.tips.filter((x): x is string => typeof x === "string") : [],
        };
        if (!target.known && !target.make) return yield* Effect.fail(refused("no-project"));
        return target;
      });

    /** The thread's agent, and its account as another machine knows it (null: the default one). */
    const agentOf = (threadId: string) =>
      Effect.gen(function* () {
        const row = (yield* sql<{ agent: string; accountId: string | null }>`SELECT agent, account_id AS accountId FROM threads WHERE id = ${threadId}`.pipe(Effect.orDie))[0];
        if (row === undefined) return null;
        return { agent: row.agent, account: (yield* accountRef(config.accounts, row.agent, row.accountId ?? "")).accountName };
      });

    /** Whether the machine says the thread's agent is signed out there, on the account it would arrive on. */
    const signedOutThere = (peer: PeerHttp, threadId: string) =>
      Effect.gen(function* () {
        const of = yield* agentOf(threadId);
        if (of === null) return false;
        const query = new URLSearchParams({ agent: of.agent, ...(of.account === null ? {} : { account: of.account }) });
        const a = yield* tryPromise(() => peer.json("GET", `${THREAD_MOVE_READY_PATH}?${query}`)).pipe(Effect.timeout(READY_WAIT), Effect.option);
        return Option.isSome(a) && a.value.status === 200 && (a.value.body as { signedIn?: unknown } | null)?.signedIn === false;
      });

    /** Files that went there are the thread's: not pending ones, which expire. */
    const keepFiles = (threadId: string, ids: ReadonlyArray<string>) =>
      ids.length === 0 ? Effect.void : sql`UPDATE attachments SET thread_id = ${threadId} WHERE thread_id IS NULL AND id IN ${sql.in([...ids])}`.pipe(Effect.orDie, Effect.asVoid);

    /** Messages queued here after the bundle was made go after it. */
    const sendLeft = (moveId: string, peer: PeerHttp) =>
      Effect.gen(function* () {
        const row = yield* Moves.get(moveId, "out");
        const threadId = row?.threadId ?? null;
        if (row === null || threadId === null) return;
        for (const q of yield* Queued.list(threadId)) {
          // It would run there as the owner's: a guest's words stay in the queue here.
          if (q.actor !== undefined && !q.actorIsOwner) stuck.add(q.id);
          if (stuck.has(q.id)) continue;
          const ids = q.attachments.map((a) => a.id);
          // Not before a look tells that it takes files with a message (`thread`).
          const seen = Moves.awayOf(row);
          if (ids.length > 0 && seen?.thread === undefined) {
            // Not looked yet: what follows waits behind it, in order.
            if (seen === null) return;
            continue;
          }
          const attachments = yield* sendFiles(peer, config.attachmentsDir, ids).pipe(
            // It won't take that file: the message stays in the queue here, to be edited or removed.
            Effect.catchTag("AttachmentRejected", () => Effect.sync(() => (stuck.add(q.id), null))),
          );
          if (attachments === null) continue;
          // Taken back or removed while its files went.
          if (!(yield* Queued.list(threadId)).some((now_) => now_.id === q.id)) continue;
          const gone = yield* tryPromise(() => peer.json("POST", `/thread-move/in/${moveId}/message`, { text: q.text, attachments, late: true, key: q.id })).pipe(
            Effect.timeout("60 seconds"),
            Effect.option,
            Effect.tap((a) => (Option.isSome(a) && a.value.status === 204 ? keepFiles(threadId, ids).pipe(Effect.andThen(Queued.remove(threadId, q.id))) : Effect.void)),
            Effect.uninterruptible,
          );
          if (Option.isNone(gone) || gone.value.status !== 204) return;
          yield* config.chat.workspaceChanged;
        }
      }).pipe(withSql, Effect.catchCause(() => Effect.void));

    // ---- source: following a thread that works there -------------------------------------------
    /** Tells the target of the commit until it hears, then follows. */
    const followOn = (moveId: string, hostId: string, peer: PeerHttp) =>
      withBackoff(
        tryPromise(() => peer.json("POST", `/thread-move/in/${moveId}/commit`)).pipe(
          Effect.map((r) => (r.status === 204 || r.status === 404 ? { done: true as const, value: undefined } : { done: false as const })),
          Effect.orElseSucceed(() => ({ done: false as const })),
        ),
      ).pipe(Effect.andThen(sendLeft(moveId, peer)), Effect.andThen(FiberMap.run(runners, `follow:${moveId}`, follow(moveId, hostId), { onlyIfMissing: true })), Effect.asVoid);

    /** Its row here shows what it has queued and running there. */
    const showThere = (threadId: string, t: MoveThreadNow | undefined) =>
      Effect.suspend(() => {
        const key = t === undefined ? undefined : JSON.stringify([t.queue, t.queuePaused, t.queueResumesAt, t.switchesTo, t.backgroundJobs]);
        if (shownThere.get(threadId) === key) return Effect.void;
        if (t === undefined || key === undefined) shownThere.delete(threadId);
        else shownThere.set(threadId, key);
        return config.chat.setAwayView(threadId, t === undefined ? null : { queue: t.queue, queuePaused: t.queuePaused, queueResumesAt: t.queueResumesAt, switchesTo: t.switchesTo, backgroundJobs: t.backgroundJobs });
      });

    /** Writes settings into the copy here, whatever this machine makes of them. */
    const writeHere = (threadId: string, patch: MoveSettingsPatch) =>
      Effect.gen(function* () {
        const now_ = settingsOf(yield* config.chat.threadNow(threadId));
        const next = withSettings(now_, patch);
        const effort = next.effort ?? null;
        if (next.agent !== now_.agent) {
          const { id: accountId } = yield* accountNamed(config.accounts, next.agent, null);
          yield* Threads.switchAgent(threadId, { agent: next.agent, model: next.model, effort, accountId, pending: { fromAgent: now_.agent, fromModel: now_.model } });
        } else if (next.model !== now_.model || next.effort !== now_.effort) yield* Threads.setModel(threadId, next.model, effort);
        if (next.permissionMode !== now_.permissionMode) yield* Threads.setPermissionMode(threadId, next.permissionMode);
        if (next.sandbox !== now_.sandbox) yield* Threads.setSandbox(threadId, next.sandbox);
        if (next.title !== now_.title) yield* Threads.rename(threadId, next.title);
        yield* config.chat.workspaceChanged;
      }).pipe(withSql);

    const confined = (threadId: string) =>
      Effect.flatMap(Cards.byThread(threadId), (card) => (Option.isSome(card) ? Cards.mustSandbox(card.value.id) : Effect.succeed(false))).pipe(withSql);

    /** The settings it left with: what was set here before the first look is told from what was not. */
    const leftWith = (row: Moves.MoveRow): MoveSettings | undefined => {
      const t = loadManifest(row)?.threads[0];
      return t === undefined ? undefined : { title: t.title, agent: t.agent, model: t.model, permissionMode: t.permissionMode, sandbox: t.sandbox, ...(t.effort === undefined ? {} : { effort: t.effort }) };
    };
    /**
     * The thread's settings on both machines: what changed there since the last look (`base`) is
     * written here, what was changed here goes there. Refused there: it is put back here.
     */
    const levelSettings = (moveId: string, threadId: string, base: MoveSettings | undefined, there: MoveThreadNow, p: PeerHttp) =>
      Effect.gen(function* () {
        const local = settingsOf(yield* config.chat.threadNow(threadId));
        const ours = base === undefined ? null : settingsDiff(base, local);
        const theirs = settingsDiff(base ?? local, there);
        const take = Object.fromEntries(Object.entries(theirs ?? {}).filter(([k]) => ours === null || !(k in ours))) as MoveSettingsPatch;
        if (Object.keys(take).length > 0) yield* writeHere(threadId, take);
        const mine = withSettings(local, take);
        const pending = ours === null ? null : settingsDiff(there, mine);
        if (pending === null) return { thread: there };
        const answer = yield* tryPromise(() => p.json("POST", `/thread-move/in/${moveId}/message`, { settings: pending })).pipe(Effect.timeout("60 seconds"), Effect.option);
        if (Option.isSome(answer) && answer.value.status === 204) {
          forgetLooked(moveId);
          return { thread: withSettings(there, pending) };
        }
        if (Option.isNone(answer) || answer.value.status !== 409) return { thread: there };
        yield* writeHere(threadId, settingsDiff(mine, there) ?? {});
        return { thread: there, refused: reasonOf(answer.value.body) };
      });

    /** What was mirrored of a turn, for what waits for it here: its files' rows, a design's comment. */
    const mirrored = (threadId: string, events: ReadonlyArray<{ readonly turnId: string; readonly body: EventBody }>) =>
      Effect.forEach(
        events,
        ({ turnId, body }) => {
          // It did arrive: the same words again are meant.
          if (body.type === "user-message" && unsure.get(threadId)?.text === body.text) unsure.delete(threadId);
          if (body.type === "user-message" && (body.attachments?.length ?? 0) > 0)
            return sql`UPDATE attachments SET thread_id = ${threadId}, turn_id = ${turnId} WHERE id IN ${sql.in(body.attachments!.map((a) => a.id))}`;
          const outcome = body.type === "turn-completed" ? "completed" : body.type === "turn-failed" ? "failed" : body.type === "turn-interrupted" ? "interrupted" : null;
          return outcome === null || config.turnEnded === undefined ? Effect.void : config.turnEnded({ threadId, turnId, outcome });
        },
        { discard: true },
      ).pipe(Effect.catchCause(() => Effect.void));

    /** One look at the thread there: its news goes into the read-only copy here, and both are brought level. Null: not reachable. */
    const lookAway = (moveId: string, hostId: string): Effect.Effect<{ readonly away: MoveNews["away"]; readonly refused?: MoveRefusal } | null> =>
      Effect.scoped(
        Effect.gen(function* () {
          const p = yield* config.peer(hostId);
          if (p === null) return null;
          yield* Effect.addFinalizer(() => Effect.sync(p.release));
          let why: MoveRefusal | undefined;
          for (;;) {
            const row = yield* Moves.get(moveId, "out").pipe(withSql);
            if (row === null || row.threadId === null) return null;
            const threadId = row.threadId;
            const seen = Moves.awayOf(row);
            const answer = yield* tryPromise(() => p.json("GET", `/thread-move/in/${moveId}?after=${seen?.seq ?? 0}`)).pipe(Effect.timeout("60 seconds"), Effect.option);
            if (Option.isNone(answer) || answer.value.status !== 200) return null;
            const body = answer.value.body as { resumed?: unknown; news?: unknown } | null;
            if (body?.resumed === true && !row.worktreeRemoved) yield* resumedOut(sourceDeps, moveId);
            const news = Option.getOrNull(decodeNews(body?.news));
            if (news === null) return null;
            const there = Option.getOrNull(decodeThread(news.thread));
            const settled = there === null ? null : yield* levelSettings(moveId, threadId, seen?.thread ?? leftWith(row), there, p);
            why = (settled !== null && "refused" in settled ? settled.refused : undefined) ?? why;
            const thread = settled?.thread ?? seen?.thread;
            const theirs = marksOf(news.artifacts);
            // Before the turns that name them: a card in the chat opens at once.
            const artifacts =
              config.artifacts === undefined || theirs === null
                ? seen?.artifacts
                : yield* Effect.flatMap(sql<{ projectId: string }>`SELECT project_id AS "projectId" FROM threads WHERE id = ${threadId}`, ([t]) =>
                    t === undefined ? Effect.succeed(seen?.artifacts ?? []) : syncArtifacts({ artifacts: config.artifacts!, peer: p, moveId, threadId, projectId: t.projectId, base: seen?.artifacts ?? [], theirs }),
                  );
            const next = JSON.stringify({ ...news.away, seq: news.seq, ...(thread === undefined ? {} : { thread }), ...(artifacts === undefined ? {} : { artifacts }) });
            if (next !== row.away) {
              const events = news.events.flatMap((e) => Option.match(decodeEvent(e.body), { onNone: () => [], onSome: (b) => [{ turnId: e.turnId, body: b }] }));
              // Whole: cut half way, the next look would add the same turns again.
              yield* config.chat.mirrorMoved(threadId, events, Moves.update(moveId, "out", { away: next }, now()).pipe(withSql)).pipe(Effect.andThen(mirrored(threadId, events)), Effect.uninterruptible);
              yield* publish;
            }
            yield* showThere(threadId, thread);
            if (!news.more) return { away: news.away, ...(why === undefined ? {} : { refused: why }) };
          }
        }),
      ).pipe(
        Effect.catchCause(() => Effect.succeed(null)),
        // Two at once would add the same turns twice.
        lookLock(moveId).withPermits(1),
      );

    /** Looks again at once, and often for a while. */
    const lookSoon = (gone: Moves.MoveRow) =>
      Effect.gen(function* () {
        toldAt.set(gone.moveId, now());
        if (!gone.follow || gone.peerHostId === null) return;
        yield* FiberMap.remove(runners, `follow:${gone.moveId}`);
        yield* FiberMap.run(runners, `follow:${gone.moveId}`, follow(gone.moveId, gone.peerHostId));
      });

    /** Follows a thread until it is back here or its copy is deleted; brings it back once done, when asked to. */
    const follow = (moveId: string, hostId: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        // As last seen, until the first look.
        const known = yield* Moves.get(moveId, "out").pipe(withSql);
        if (known?.follow === true && known.threadId !== null) yield* showThere(known.threadId, Moves.awayOf(known)?.thread);
        for (;;) {
          const away = (yield* lookAway(moveId, hostId))?.away ?? null;
          const row = yield* Moves.get(moveId, "out").pipe(withSql);
          if (row === null || !row.follow || row.threadId === null || (row.state !== "committed" && row.state !== "done")) return;
          if (away !== null && (yield* Queued.list(row.threadId).pipe(withSql)).some((q) => !stuck.has(q.id)))
            yield* Effect.scoped(
              Effect.gen(function* () {
                const p = yield* config.peer(hostId);
                if (p === null) return;
                yield* Effect.addFinalizer(() => Effect.sync(p.release));
                yield* sendLeft(moveId, p);
              }),
            ).pipe(Effect.ignore);
          if (row.home && away !== null && (away.state === "done" || away.state === "failed")) {
            const back = yield* bringBack(row.threadId, false).pipe(Effect.result);
            // Gone again meanwhile, or at work: asked once more later. Anything else is the person's to see.
            if (back._tag === "Success") {
              yield* backOrStay(moveId, back.success.moveId);
              continue;
            }
            const why = back.failure instanceof ThreadMoveRefused ? back.failure.reason : "failed";
            if (why !== "offline" && why !== "no-wake" && why !== "busy") yield* Moves.update(moveId, "out", { home: false }, now()).pipe(withSql, Effect.andThen(publish));
          }
          if (away === null && row.home && Moves.awayOf(row)?.state !== "asking" && now() - (wokenAt.get(hostId) ?? row.createdAt) > (wokenAt.has(hostId) ? WAKE_EVERY_MS : HOST_SETTLE_MS)) {
            // It went to sleep with work that is done: woken once, so the work can come back.
            wokenAt.set(hostId, now());
            yield* wake(hostId);
          }
          yield* sleep(away?.state === "working" || now() - (toldAt.get(moveId) ?? 0) < FOLLOW_IDLE_MS ? FOLLOW_WORKING_MS : FOLLOW_IDLE_MS);
        }
      }).pipe(Effect.catchCause(() => Effect.void));

    /** Waits for the move back; one that failed is left to the person. */
    const backOrStay = (moveId: string, backId: string) =>
      Effect.gen(function* () {
        for (;;) {
          const inn = yield* Moves.get(backId, "in").pipe(withSql);
          if (inn === null || inn.state === "committed") return;
          if (inn.state === "failed" || inn.state === "aborted") return yield* Moves.update(moveId, "out", { home: false }, now()).pipe(withSql, Effect.andThen(publish));
          yield* sleep(IMPORT_POLL_MS);
        }
      });

    /** A first message's host, once it is up and its agent signed in there; what it waits for shows meanwhile. */
    const hostReady = (moveId: string, hostId: string, threadId: string | null): Effect.Effect<PeerHttp, never, Scope.Scope> =>
      Effect.acquireRelease(
        Effect.gen(function* () {
          const began = now();
          for (;;) {
            // Not paired yet: a cloud host just made is, as soon as it answers.
            const p = yield* config.peer(hostId).pipe(Effect.orElseSucceed(() => null));
            const waits = p === null ? "host" : threadId !== null && (yield* signedOutThere(p, threadId)) ? "agent" : null;
            if (p !== null && waits === null) {
              waiting.delete(moveId);
              yield* publish;
              return p;
            }
            p?.release();
            if (waits !== null && waiting.get(moveId) !== waits) {
              waiting.set(moveId, waits);
              yield* publish;
            }
            yield* sleep(waits === "host" && now() - began < STARTING_MS ? STARTING_POLL_MS : START_POLL_MS);
          }
        }).pipe(Effect.onExit(() => Effect.sync(() => waiting.delete(moveId)))),
        (p) => Effect.sync(p.release),
        { interruptible: true },
      );

    const runPush = (moveId: string, hostId: string): Effect.Effect<void> =>
      Effect.scoped(
        Effect.gen(function* () {
          const claimed = yield* Moves.get(moveId, "out").pipe(withSql);
          if (claimed === null) return;
          const giveUp = (reason: MoveRefusal) => abortOut(sourceDeps, moveId, reason).pipe(Effect.andThen(audit("move-abort", null, { moveId, reason })), Effect.andThen(publish));
          const start = Moves.startOf(claimed);
          // Followed at once after a restart: its host may sleep, which only following it (`home`) wakes.
          if (claimed.follow && (claimed.state === "committed" || claimed.state === "done")) {
            yield* FiberMap.run(runners, `follow:${moveId}`, follow(moveId, hostId), { onlyIfMissing: true });
            if (claimed.state === "done") return;
          }
          // One that may wait for its host (it is starting, or was woken) does not wait for good.
          const first = start?.first !== undefined && claimed.manifest === null;
          const waited = yield* first
            ? hostReady(moveId, hostId, claimed.threadId).pipe(Effect.timeoutOption(START_WAIT))
            : start === null || claimed.manifest !== null
              ? Effect.map(peerOf(hostId), Option.some)
              : peerOf(hostId, STARTING_POLL_MS).pipe(Effect.timeoutOption(HOST_WAIT));
          if (Option.isNone(waited)) return yield* giveUp("offline");
          const peer = waited.value;
          if (claimed.state === "moving" && claimed.manifest === null) {
            const target = yield* askProject(claimed.threadId, start !== null, peer).pipe(Effect.result);
            if (target._tag === "Failure") return yield* giveUp(target.failure.reason);
            const built = yield* buildOut(sourceDeps, moveId, target.success).pipe(Effect.result);
            yield* publish;
            if (built._tag === "Failure") return;
          }
          const row = yield* Moves.get(moveId, "out").pipe(withSql);
          const manifest = loadManifest(row);
          if (row === null || manifest === null) return;
          const fail = (reason: MoveRefusal) =>
            Effect.gen(function* () {
              yield* abortPeer(moveId, hostId);
              yield* abortOut(sourceDeps, moveId, reason);
              yield* audit("move-abort", null, { moveId, reason });
              progress.delete(`out:${moveId}`);
              yield* publish;
            });
          if (row.state === "moving") {
            const staging = stagingDir(config.dataDir, "out", moveId);
            // Upload: what the target has, then each part from there.
            const have = yield* withBackoff<{ readonly status: number; readonly body: unknown }>(
              tryPromise(() => peer.json("POST", "/thread-move/in", { manifest })).pipe(
                Effect.map((r) => (r.status === 200 || r.status === 409 ? { done: true as const, value: r } : { done: false as const })),
                Effect.orElseSucceed(() => ({ done: false as const })),
              ),
            );
            if (have.status === 409) return yield* fail(reasonOf(have.body));
            let offsets = (have.body as { have?: Record<string, number> } | null)?.have ?? {};
            const haveOfBody = (body: unknown): Record<string, number> | undefined => (body as { have?: Record<string, number> } | null)?.have;
            /** Rounds of upload → import: a part the target found corrupt (and deleted) is uploaded again. */
            let rounds = 0;
            let importAnswer: { readonly status: number; readonly body: unknown };
            for (;;) {
            let sent = 0;
            for (const part of manifest.parts) {
              const file = part.name === "repo.bundle" ? join(staging, "repo.bundle") : partPath(staging, part.name);
              for (;;) {
                const at = Math.min(Math.max(offsets[part.name] ?? 0, 0), part.size);
                progress.set(`out:${moveId}`, sent + at);
                if (at >= part.size) break;
                // Slices: the LAN app ends any request not received within `LAN_REQUEST_TIMEOUT_MS`.
                const length = Math.min(part.size - at, PUT_SLICE_BYTES);
                const put = yield* tryPromise(() => peer.upload(`/thread-move/in/${moveId}/${part.name}?offset=${at}`, file, at, length)).pipe(Effect.option);
                if (Option.isSome(put) && put.value.status === 204) {
                  offsets = { ...offsets, [part.name]: at + length };
                  progress.set(`out:${moveId}`, sent + at + length);
                  Effect.runFork(publishSoon);
                  continue;
                }
                if (Option.isSome(put) && put.value.status === 409) {
                  offsets = { ...offsets, ...((put.value.body as { have?: Record<string, number> } | null)?.have ?? {}) };
                  continue;
                }
                if (Option.isSome(put) && put.value.status === 404) return yield* fail("refused");
                yield* sleep(BACKOFF_START_MS);
                const status = yield* tryPromise(() => peer.json("GET", `/thread-move/in/${moveId}`)).pipe(Effect.option);
                if (Option.isSome(status) && status.value.status === 200) offsets = { ...offsets, ...((status.value.body as { have?: Record<string, number> } | null)?.have ?? {}) };
                Effect.runFork(publishSoon);
              }
              sent += part.size;
              yield* Moves.update(moveId, "out", { bytesDone: sent }, now()).pipe(withSql);
              Effect.runFork(publishSoon);
            }
            // The import runs on the target's own fiber: `202` while it runs (asked again), then its outcome.
            importAnswer = yield* Effect.gen(function* () {
              let wait = BACKOFF_START_MS;
              for (;;) {
                const r = yield* tryPromise(() => peer.json("POST", `/thread-move/in/${moveId}/import`)).pipe(Effect.option);
                if (Option.isSome(r) && r.value.status === 202) {
                  yield* sleep(IMPORT_POLL_MS);
                  wait = BACKOFF_START_MS;
                  continue;
                }
                if (Option.isSome(r) && (r.value.status === 200 || r.value.status === 409 || r.value.status === 404)) return r.value;
                yield* sleep(wait);
                wait = Math.min(wait * 2, BACKOFF_MAX_MS);
              }
            });
            const missing = importAnswer.status === 409 ? haveOfBody(importAnswer.body) : undefined;
            if (missing !== undefined && ++rounds <= REUPLOAD_ROUNDS_MAX) {
              offsets = { ...offsets, ...missing };
              // Sending again: not all there after all.
              yield* Moves.update(moveId, "out", { bytesDone: 0 }, now()).pipe(withSql);
              continue;
            }
            break;
            }
            const imported = importAnswer;
            if (imported.status !== 200) return yield* fail(reasonOf(imported.body));
            const targetThreadId = (imported.body as { threadId?: unknown } | null)?.threadId;
            yield* commitOut(sourceDeps, moveId, { name: peer.name, hostId }, typeof targetThreadId === "string" ? targetThreadId : null);
            yield* audit("move-commit", null, { moveId, to: peer.name });
            progress.delete(`out:${moveId}`);
            yield* publish;
          }
          if (row.follow) return yield* followOn(moveId, hostId, peer);
          // The target's commit, then "resumed" by polling (the target cannot reach this machine).
          yield* withBackoff(
            tryPromise(() => peer.json("POST", `/thread-move/in/${moveId}/commit`)).pipe(
              Effect.map((r) => (r.status === 204 || r.status === 404 ? { done: true as const, value: undefined } : { done: false as const })),
              Effect.orElseSucceed(() => ({ done: false as const })),
            ),
          );
          for (;;) {
            const current = yield* Moves.get(moveId, "out").pipe(withSql);
            if (current === null || current.worktreeRemoved || current.state === "aborted") return;
            const status = yield* tryPromise(() => peer.json("GET", `/thread-move/in/${moveId}`)).pipe(Effect.option);
            if (Option.isSome(status) && status.value.status === 200 && (status.value.body as { resumed?: unknown } | null)?.resumed === true) {
              yield* resumedOut(sourceDeps, moveId);
              yield* publish;
              return;
            }
            yield* sleep(RESUMED_POLL_MS);
          }
        }),
      ).pipe(Effect.catchCause(() => Effect.void));

    const moveTo: ThreadMoveShape["moveTo"] = (threadId, hostId, options = {}) =>
      Effect.scoped(
        Effect.gen(function* () {
          const listed = yield* (config.hostName ?? (() => Effect.succeed(null)))(hostId);
          const known = options.start === undefined ? null : listed;
          const p = yield* known === null ? peerNow(hostId) : peerNow(hostId).pipe(Effect.orElseSucceed(() => null));
          const start: Moves.MoveStart | undefined = options.start !== undefined ? { first: options.start } : options.running === true ? { running: true } : undefined;
          if (p !== null) yield* Effect.addFinalizer(() => Effect.sync(p.release));
          // Work for a host that is still starting waits for it; one that sleeps is woken. One that
          // can't be (no hours left, no package, just away) is refused before the turn here is cut.
          else if (start === undefined) return yield* Effect.fail(refused("offline"));
          else if (!(yield* wake(hostId))) {
            const late = yield* Effect.scoped(peerOf(hostId).pipe(Effect.timeoutOption(LINK_WAIT))).pipe(Effect.orElseSucceed(() => Option.none()));
            if (Option.isNone(late)) return yield* Effect.fail(refused("offline"));
          }
          // AFT-644: refused before anything moves when the target's CLI for this chat's agent is
          // signed out (credentials are never copied). A host too old to answer is not refused.
          if (p !== null && options.start === undefined && (yield* signedOutThere(p, threadId))) return yield* Effect.fail(refused("agent-signed-out"));
          const name = listed ?? p?.name ?? (yield* sql<{ name: string }>`SELECT name FROM paired_hosts WHERE host_id = ${hostId}`.pipe(Effect.orDie))[0]?.name ?? "";
          const moveId = randomUUID();
          // Only the claim here (quick); the runner builds the bundle, then uploads it.
          yield* claimOut(sourceDeps, { threadId, moveId, peer: { name, hostId }, mode: "push", ...(start === undefined ? {} : { start }), home: options.home === true });
          // Said at once, not after a first try to reach it.
          if (p === null && options.start !== undefined) waiting.set(moveId, "host");
          yield* audit("move-begin", null, { moveId, to: name });
          yield* FiberMap.run(runners, `out:${moveId}`, runPush(moveId, hostId), { onlyIfMissing: true });
          yield* publish;
          return { moveId };
        }),
      );

    /** A thread that works on another machine: its move, and who has it. */
    const workingThere = (threadId: string) =>
      Effect.gen(function* () {
        const gone = yield* Moves.goneOutOf(threadId).pipe(withSql);
        if (gone === null || gone.peerHostId === null) return yield* Effect.fail(new NotFound({ what: "thread", id: threadId }));
        return { ...gone, peerHostId: gone.peerHostId };
      });
    const post = (p: PeerHttp, gone: Moves.MoveRow, body: unknown) =>
      tryPromise(() => p.json("POST", `/thread-move/in/${gone.moveId}/message`, body)).pipe(
        Effect.mapError(() => refused("offline")),
        Effect.flatMap((a) => (a.status === 204 ? Effect.void : Effect.fail(refused(a.status === 404 ? "host-old" : reasonOf(a.body))))),
      );

    /** Tells the machine a thread went to (`/message` there). */
    const tellThere = (threadId: string, body: { readonly stop: true } | { readonly answer: ApprovalAnswer }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const gone = yield* workingThere(threadId);
          yield* post(yield* awakePeer(gone.peerHostId), gone, body);
          // Its copy shows it, and what follows, at once.
          yield* lookSoon(gone);
        }),
      );

    /** The last message whose answer never came, by thread. */
    const unsure = new Map<string, { readonly same: string; readonly text: string; readonly key: string; readonly at: number }>();
    /** Messages that have not gone yet (their machine wakes), by key: each can be taken back until it goes. */
    const unsent = new Map<string, Deferred.Deferred<void>>();
    const takeBack: ThreadMoveShape["takeBack"] = (key) =>
      Effect.suspend(() => {
        const held = unsent.get(key);
        return held === undefined || !unsent.delete(key) ? Effect.succeed(false) : Deferred.succeed(held, undefined).pipe(Effect.as(true));
      });
    const message: ThreadMoveShape["message"] = (threadId, text, extras = {}) =>
      Effect.gen(function* () {
        const { key } = extras;
        if (key === undefined) return yield* sayThere(threadId, text, extras);
        const held = yield* Deferred.make<void>();
        unsent.set(key, held);
        yield* sayThere(threadId, text, extras).pipe(
          Effect.raceFirst(Deferred.await(held).pipe(Effect.andThen(Effect.fail(refused("offline"))))),
          Effect.ensuring(Effect.sync(() => void (unsent.get(key) === held && unsent.delete(key)))),
        );
      });
    const sayThere: ThreadMoveShape["message"] = (threadId, text, { attachmentIds = [], sendAt, key: own } = {}) =>
      Effect.scoped(
        Effect.gen(function* () {
          const gone = yield* workingThere(threadId);
          // Read before the look below: that one may bring the message whose answer got lost.
          const last = unsure.get(threadId);
          let p = yield* awakePeer(gone.peerHostId);
          // Its agent, model and access as picked here, and what was drawn here, get there first.
          let look = yield* lookAway(gone.moveId, gone.peerHostId);
          if (look === null) {
            // The link was one to a machine that had just gone to sleep: now it is known to be down, and that machine is woken.
            p = yield* awakePeer(gone.peerHostId);
            look = yield* lookAway(gone.moveId, gone.peerHostId);
          }
          if (look?.refused !== undefined) return yield* Effect.fail(refused(look.refused));
          const base = Moves.awayOf((yield* Moves.get(gone.moveId, "out").pipe(withSql)) ?? gone)?.thread;
          // One from before files and times would send the words without them.
          const left = leftWith(gone);
          const local = settingsOf(yield* config.chat.threadNow(threadId));
          const changed = left !== undefined && settingsDiff({ ...left, title: local.title }, local) !== null;
          if (base === undefined && (attachmentIds.length > 0 || sendAt !== undefined || changed)) return yield* Effect.fail(refused(look === null ? "offline" : "host-old"));
          const attachments = yield* sendFiles(p, config.attachmentsDir, attachmentIds).pipe(withSql);
          if (base !== undefined && settingsDiff(base, settingsOf(yield* config.chat.threadNow(threadId))) !== null) return yield* Effect.fail(refused("offline"));
          // Sent again after an answer that got lost: the same key, so it is said once.
          const same = JSON.stringify([text, attachmentIds, sendAt]);
          const key = own ?? (last?.same === same && now() - last.at < UNSURE_MS ? last.key : randomUUID());
          // From here on it may be there.
          if (own !== undefined && !unsent.delete(own)) return yield* Effect.fail(refused("offline"));
          unsure.set(threadId, { same, text, key, at: now() });
          yield* post(p, gone, { text, attachments, key, ...(sendAt === undefined ? {} : { sendAt }) }).pipe(
            Effect.tapError((e) => Effect.sync(() => void (e.reason === "offline" ? undefined : unsure.delete(threadId)))),
          );
          unsure.delete(threadId);
          yield* keepFiles(threadId, attachmentIds);
          yield* lookSoon(gone);
        }),
      );
    const stop: ThreadMoveShape["stop"] = (threadId) => tellThere(threadId, { stop: true });
    const answer: ThreadMoveShape["answer"] = (threadId, given) => tellThere(threadId, { answer: given });

    /** A queued message taken back to be edited: its files are this machine's own. */
    const filesHere = (gone: Moves.MoveRow, taken: QueuedMessage): QueuedMessage => ({
      ...taken,
      attachments: (Moves.awayOf(gone)?.thread?.queue ?? []).find((q) => q.id === taken.id)?.attachments ?? [],
    });

    const runThere = (rpc: Parameters<Elsewhere>[0], payload: { readonly threadId: string }, gone: Moves.MoveRow & { peerHostId: string; peerThreadId: string }) => {
      const asked = { ...payload, threadId: gone.peerThreadId };
      if (!LOOK_TAGS.has(rpc._tag))
        return Effect.scoped(
          Effect.gen(function* () {
            const value = yield* callThere(yield* awakePeer(gone.peerHostId), rpc, asked);
            // Its changes are others now.
            forgetLooked(gone.moveId);
            yield* lookSoon(gone);
            return rpc._tag === "TakeQueuedMessage" ? filesHere(gone, value as QueuedMessage) : value;
          }),
        );
      const key = `${gone.moveId} ${rpc._tag} ${JSON.stringify(payload)}`;
      const away = Moves.awayOf(gone);
      const kept = looked.get(key);
      // No event of the thread says that an account was signed in.
      if (rpc._tag !== "ListThreadAccounts" && kept !== undefined && kept.seq === away?.seq && away.state !== "working") return Effect.succeed(kept.value);
      return Effect.scoped(
        Effect.gen(function* () {
          const p = yield* config.peer(gone.peerHostId);
          if (p === null) return kept === undefined ? yield* Effect.fail(refused("offline")) : kept.value;
          yield* Effect.addFinalizer(() => Effect.sync(p.release));
          const value = yield* callThere(p, rpc, asked);
          looked.delete(key);
          looked.set(key, { seq: away?.seq ?? 0, value });
          for (const old of [...looked.keys()].slice(0, Math.max(0, looked.size - LOOKED_MAX))) looked.delete(old);
          return value;
        }),
      );
    };

    /** The thread's move out, while it works on the machine it went to. */
    const awayNow = (threadId: string) =>
      Effect.gen(function* () {
        if ((yield* Moves.threadMoveState(threadId)) !== "moved") return null;
        const gone = yield* Moves.goneOutOf(threadId);
        if (gone === null || !gone.follow || gone.peerHostId === null || gone.peerThreadId === null) return null;
        return { ...gone, peerHostId: gone.peerHostId, peerThreadId: gone.peerThreadId };
      }).pipe(withSql);

    /** One call there now; a machine that sleeps stays asleep. */
    const callNow = (hostId: string, rpc: Rpc.AnyWithProps, payload: unknown): Effect.Effect<unknown, unknown> =>
      Effect.scoped(
        Effect.gen(function* () {
          const p = yield* peerNow(hostId);
          if (p === null) return yield* Effect.fail(refused("offline"));
          yield* Effect.addFinalizer(() => Effect.sync(p.release));
          return yield* callThere(p, rpc, payload);
        }),
      );

    /** A stream from there, for as long as it is read: taken up again each time the machine is back. */
    const streamNow = (hostId: string, tag: string, payload: unknown): Stream.Stream<unknown, unknown> =>
      Stream.unwrap(
        Effect.gen(function* () {
          const p = yield* peerNow(hostId);
          if (p === null) return Stream.fail(refused("offline"));
          yield* Effect.addFinalizer(() => Effect.sync(p.release));
          return streamThere(p, AftermathRpcs.requests.get(tag) as unknown as Rpc.AnyWithProps, payload);
        }),
      ).pipe(Stream.retry(Schedule.spaced(STREAM_AGAIN).pipe(Schedule.while(({ input }: { readonly input: unknown }) => input instanceof ThreadMoveRefused && input.reason === "offline"))));

    const terminalThere: ThreadMoveShape["terminalThere"] = <A>(tag: string, terminalId: string) => {
      const at = awayTerminal(terminalId);
      if (at === null) return null;
      // A machine that was forgotten has none of them any more.
      return streamNow(at.hostId, tag, { terminalId: at.terminalId }).pipe(
        Stream.mapError((e) => (e instanceof OwnerOnlySetting ? e : new TerminalNotFound({ terminalId }))),
      ) as Stream.Stream<A, TerminalNotFound | OwnerOnlySetting>;
    };
    const watchThere: ThreadMoveShape["watchThere"] = (payload) =>
      Effect.gen(function* () {
        if (payload.target.kind !== "thread") return null;
        const gone = yield* awayNow(payload.target.threadId);
        if (gone === null) return null;
        return streamNow(gone.peerHostId, "EditorWatch", { ...payload, target: { kind: "thread", threadId: gone.peerThreadId } }).pipe(Stream.catch(() => Stream.empty)) as Stream.Stream<EditorFileChange>;
      });

    /**
     * The calls of the side panel's Editor and Terminal, and of what a thread's page asks of its folder,
     * about a thread that works there; null: this one is not among them, or it works here.
     */
    const panelThere = (rpc: Rpc.AnyWithProps, payload: unknown): Effect.Effect<Effect.Effect<unknown, unknown> | null> => {
      const { terminalId, threadId, target } = payload as { readonly terminalId?: string; readonly threadId?: string | null; readonly target?: EditorTarget };
      const at = terminalId === undefined ? null : awayTerminal(terminalId);
      if (at !== null) {
        const asked = callNow(at.hostId, rpc, { ...(payload as object), terminalId: at.terminalId });
        const offline = (then: Effect.Effect<unknown, unknown>) => asked.pipe(Effect.catchIf((e) => e instanceof ThreadMoveRefused, () => then));
        switch (rpc._tag) {
          // Said again, with the same number, until it is back.
          case "WriteTerminal":
            return Effect.succeed(offline(Effect.fail(new TerminalBusy({ queuedBytes: 0, max: TERMINAL_INPUT_QUEUE_MAX_BYTES }))));
          // The next replay sends the size again; a shell nobody looks at ends by itself.
          case "ResizeTerminal":
          case "CloseTerminal":
            return Effect.succeed(offline(Effect.void));
          default:
            return Effect.succeed(null);
        }
      }
      const byThread = rpc._tag === "OpenTerminal" || rpc._tag.startsWith("Editor") || NOW_TAGS.has(rpc._tag);
      const about = target?.kind === "thread" ? target.threadId : byThread ? threadId : null;
      if (about == null) return Effect.succeed(null);
      return Effect.map(awayNow(about), (gone) => {
        if (gone === null) return null;
        const { peerHostId, peerThreadId } = gone;
        switch (rpc._tag) {
          case "EditorTargets": {
            const current: EditorTarget = { kind: "thread", threadId: about };
            return Effect.succeed({ current, targets: [{ target: current, label: "", branch: null, cardId: null, running: false }] } satisfies EditorTargets);
          }
          case "EditorOpenPath":
          case "EditorReveal":
          case "EditorOpenExternal":
            return Effect.fail(new EditorRefused({ reason: "bad-path", message: "It is on another machine" }));
          case "EditorInspectPaths":
            return callNow(peerHostId, rpc, { ...(payload as object), projectId: null, threadId: peerThreadId }).pipe(
              // Only the Editor reaches a file there.
              Effect.map((infos) => (infos as ReadonlyArray<ChatPathInfo>).map((i) => ({ ...i, openable: false, kind: i.editorPath === null ? null : i.kind }))),
            );
          case "OpenTerminal": {
            const { cols, rows, projectId } = payload as { readonly cols: number; readonly rows: number; readonly projectId?: string };
            return callNow(peerHostId, rpc, { threadId: peerThreadId, cols, rows }).pipe(
              Effect.map((info) => ({ ...(info as TerminalInfo), terminalId: awayTerminalId(peerHostId, (info as TerminalInfo).terminalId), projectId: projectId ?? null, threadId: about })),
            );
          }
          case "ListPorts":
            return callNow(peerHostId, rpc, { threadId: peerThreadId });
          default:
            return target?.kind !== "thread" ? null : callNow(peerHostId, rpc, { ...(payload as object), target: { kind: "thread", threadId: peerThreadId } });
        }
      });
    };

    const browser = yield* Effect.acquireRelease(
      Effect.sync(() =>
        makeAwayRoutes({
          tunnels,
          connect: (hostId) => () => Effect.runPromise(peerNow(hostId).pipe(Effect.orElseSucceed(() => null))),
          placeOf: (threadId) =>
            Effect.runPromise(
              Effect.gen(function* () {
                if ((yield* Moves.threadMoveState(threadId)) !== "moved") return null;
                const gone = yield* Moves.goneOutOf(threadId);
                return { hostId: gone?.peerHostId ?? "", peer: gone?.follow === true && gone.peerThreadId !== null ? { threadId: gone.peerThreadId } : null };
              }).pipe(withSql),
            ),
        }),
      ),
      (b) => Effect.promise(b.close),
    );

    const elsewhere: Elsewhere = <A, E, R>(rpc: Parameters<Elsewhere>[0], payload: unknown, here: Effect.Effect<A, E, R>): Effect.Effect<A, E | NotFound | ThreadMoveRefused, R> => {
      const sets = SETTING_TAGS.has(rpc._tag);
      if (!sets && !THERE_TAGS.has(rpc._tag) && !LOOK_TAGS.has(rpc._tag)) {
        // A stream: its handler takes it up there (`watchThere`).
        if (rpc._tag === "EditorWatch") return here;
        if (!rpc._tag.startsWith("Editor") && !rpc._tag.endsWith("Terminal") && !NOW_TAGS.has(rpc._tag)) return here;
        return Effect.flatMap(panelThere(rpc, payload), (there) => (there === null ? here : (there as Effect.Effect<A, E | NotFound | ThreadMoveRefused>)));
      }
      const about = payload as { readonly threadId: string };
      return Effect.gen(function* () {
        const gone = yield* awayNow(about.threadId);
        if (gone === null) return yield* here;
        // Still in the queue here: it did not go there yet.
        if (rpc._tag === "TakeQueuedMessage" || rpc._tag === "RemoveQueuedMessage") {
          const { id } = payload as { readonly id: string };
          if ((yield* Queued.list(about.threadId).pipe(withSql)).some((q) => q.id === id)) return yield* here;
        }
        // Its answer has the shape of this RPC's own: `callThere` decoded it with the RPC's schemas.
        if (!sets) return (yield* runThere(rpc, about, gone) as Effect.Effect<A, E | NotFound | ThreadMoveRefused>);
        // A switch that waits for a turn's end there is this one's to change: the copy here shows neither yet.
        if (rpc._tag === "SetThreadAgent" && Moves.awayOf(gone)?.thread?.switchesTo !== undefined) {
          const { accountId: _here, ...pick } = payload as { readonly threadId: string; readonly accountId?: string };
          yield* runThere(rpc, pick, gone) as Effect.Effect<unknown, E | NotFound | ThreadMoveRefused>;
        }
        // One from before this would go on as it was, while the copy here says otherwise.
        const seen = Moves.awayOf(gone);
        if (seen !== null && seen.thread === undefined) return yield* Effect.fail(refused("host-old"));
        const set = yield* here;
        forgetLooked(gone.moveId);
        yield* lookSoon(gone);
        return set;
      });
    };
    config.chat.routeAway((threadId, text, attachmentIds, sendAt) =>
      message(threadId, text, { attachmentIds, ...(sendAt === undefined ? {} : { sendAt }) }).pipe(Effect.catchTag("ThreadMoveRefused", () => Effect.fail(new NotFound({ what: "machine", id: threadId })))),
    );

    /** The host's HTTP; a cloud host that sleeps is woken for it. Refused when it stays away. */
    const awakePeer = (hostId: string): Effect.Effect<PeerHttp, NotFound | ThreadMoveRefused, Scope.Scope> =>
      Effect.gen(function* () {
        const p = yield* peerNow(hostId);
        if (p !== null) {
          yield* Effect.addFinalizer(() => Effect.sync(p.release));
          return p;
        }
        if (!(yield* wake(hostId))) return yield* Effect.fail(refused("offline"));
        const { wakeFailed } = config;
        const gaveUp: Effect.Effect<never, ThreadMoveRefused> =
          wakeFailed === undefined
            ? Effect.never
            : Effect.gen(function* () {
                do yield* sleep(config.wakeCheckMs ?? WAKE_CHECK_MS);
                while (!(yield* wakeFailed(hostId)));
                return yield* Effect.fail(refused("no-wake"));
              });
        const woken = yield* peerOf(hostId, STARTING_POLL_MS).pipe(Effect.raceFirst(gaveUp), Effect.timeoutOption(WAKE_WAIT));
        return Option.isNone(woken) ? yield* Effect.fail(refused("offline")) : woken.value;
      });

    const cancel: ThreadMoveShape["cancel"] = (moveId, fromHost) =>
      Effect.gen(function* () {
        const ownOut = yield* Moves.get(moveId, "out").pipe(withSql);
        const inn = yield* Moves.get(moveId, "in").pipe(withSql);
        // A host's window reaches only the moves into this Mac from that host (what it watches).
        const out = fromHost === undefined ? ownOut : null;
        if (fromHost !== undefined && inn?.peerHostId !== fromHost) return yield* Effect.fail(new NotFound({ what: "move", id: moveId }));
        if (out === null && inn === null) return yield* Effect.fail(new NotFound({ what: "move", id: moveId }));
        if (out !== null && out.state === "moving") {
          yield* FiberMap.remove(runners, `out:${moveId}`);
          // A bundle still being built stops too (it would write into a cancelled move).
          yield* FiberMap.remove(runners, `build:${moveId}`);
          // The runner may have committed just before it stopped: a committed move is never undone.
          const still = yield* Moves.get(moveId, "out").pipe(withSql);
          if (still?.state !== "moving") return yield* publish;
          // The target may have imported already (its answer to `/import` lost): told until it hears.
          if (out.mode === "push" && out.peerHostId !== null) yield* abortPeer(moveId, out.peerHostId);
          yield* abortOut(sourceDeps, moveId, null);
          yield* audit("move-abort", null, { moveId });
        }
        // Only while the bytes are still coming: once imported, the source may already have
        // committed (its answer lost), so only the source's own abort may undo it (`inAbort`, or a
        // 404 to the pull's commit). The UI offers no Cancel then.
        if (inn !== null && inn.state === "fetching") {
          yield* FiberMap.remove(runners, `in:${moveId}`);
          yield* FiberMap.remove(runners, `import:${moveId}`);
          const again = yield* Moves.get(moveId, "in").pipe(withSql);
          if (again?.state !== "fetching") return yield* publish;
          if (inn.mode === "pull" && inn.peerHostId !== null) {
            const p = yield* config.peer(inn.peerHostId).pipe(Effect.orElseSucceed(() => null));
            if (p !== null) {
              yield* tryPromise(() => p.json("POST", `/thread-move/out/${moveId}/abort`)).pipe(Effect.ignore);
              p.release();
            }
          }
          yield* Moves.update(moveId, "in", { state: "aborted" }, now()).pipe(withSql);
          yield* dropStagingIn(config.dataDir, moveId);
          yield* audit("move-abort", null, { moveId });
        }
        yield* publish;
      });

    // ---- routes ------------------------------------------------------------------------------
    const ok = (body?: unknown): MoveRouteAnswer => (body === undefined ? { status: 204 } : { status: 200, body });
    const notFound: MoveRouteAnswer = { status: 404 };
    const conflict = (reason: MoveRefusal, extra: Record<string, unknown> = {}): MoveRouteAnswer => ({ status: 409, body: { reason, ...extra } });
    const owner = (caller: RemoteCaller, run: Effect.Effect<MoveRouteAnswer>) => (caller.isOwner ? run : Effect.succeed(notFound));
    /** What a person did over there (a message, an answer, a sign-in): it keeps a cloud host awake a while. Not one refused: the source says those again by itself. */
    const byPerson = (caller: RemoteCaller, run: Effect.Effect<MoveRouteAnswer>) =>
      owner(caller, Effect.tap(run, (a) => Effect.sync(() => (a.status < 300 ? remoteUsed() : undefined))));
    const touch = (moveId: string, direction: Moves.MoveDirection) => Moves.update(moveId, direction, {}, now()).pipe(withSql);
    const peerFromBody = (body: unknown, fallback: string): MovePeer => {
      const target = typeof body === "object" && body !== null ? (body as { target?: unknown }).target : undefined;
      const name = typeof target === "object" && target !== null ? (target as { name?: unknown }).name : undefined;
      const hostId = typeof target === "object" && target !== null ? (target as { hostId?: unknown }).hostId : undefined;
      return { name: typeof name === "string" && name.trim() !== "" ? name.slice(0, 200) : fallback, hostId: typeof hostId === "string" ? hostId.slice(0, 64) : null };
    };

    const haveOf = (moveId: string, manifest: ThreadBundleV1) =>
      Effect.promise(async () => {
        const staging = stagingDir(config.dataDir, "in", moveId);
        const have: Record<string, number> = {};
        for (const part of manifest.parts) have[part.name] = await sizeOf(partPath(staging, part.name));
        return have;
      });

    /** What a thread that came here did since `after` (its first look: since it came). */
    const newsOf = (threadId: string, imported: Imported | null, after: number) =>
      Effect.gen(function* () {
        const from = Math.max(after, imported?.startSeq ?? 0);
        const page = yield* Events.after(threadId, from, FOLLOW_PAGE).pipe(withSql);
        const sent = imported?.sentIds ?? {};
        const events = page.flatMap((e) => {
          // Only this machine can take an answer: the question is in `away`.
          if (e.body.type === "approval-request" || e.body.type === "approval-resolved") return [];
          if (e.body.type !== "user-message" || e.body.attachments === undefined) return [{ turnId: e.turnId, body: e.body }];
          const known = e.body.attachments.filter((a) => sent[a.id] !== undefined);
          return [{ turnId: e.turnId, body: remapIds({ ...e.body, attachments: known }, new Map(Object.entries(sent))) }];
        });
        const thread = yield* config.chat.threadNow(threadId).pipe(
          Effect.map((t) => ({
            ...settingsOf(t),
            queue: t.queue?.map((q) => ({ ...q, attachments: q.attachments.flatMap((a) => (sent[a.id] === undefined ? [] : [{ ...a, id: sent[a.id]! }])) })),
            queuePaused: t.queuePaused,
            queueResumesAt: t.queueResumesAt,
            switchesTo: t.switchesTo,
            backgroundJobs: t.backgroundJobs,
          })),
          Effect.orElseSucceed(() => undefined),
        );
        const artifacts = config.artifacts === undefined ? undefined : yield* config.artifacts.marks(threadId).pipe(Effect.orElseSucceed(() => undefined));
        return { away: yield* config.chat.awayState(threadId), seq: page.at(-1)?.seq ?? from, more: page.length === FOLLOW_PAGE, events, ...(thread === undefined ? {} : { thread }), ...(artifacts === undefined ? {} : { artifacts }) } satisfies MoveNews;
      });

    /** The thread a move brought here, while it is still here; `leaving`: also on its way back, and after. */
    const cameHere = (moveId: string, leaving = false) =>
      Effect.gen(function* () {
        const row = yield* Moves.get(moveId, "in");
        return row === null || row.state !== "committed" || row.threadId === null || (!leaving && (yield* Moves.threadMoveState(row.threadId)) !== null) ? null : row.threadId;
      }).pipe(withSql);

    /** Remembers a message the source sent, by its key. */
    const noteSaid = (moveId: string, key: string) =>
      Effect.gen(function* () {
        const imported = importedOf(yield* Moves.get(moveId, "in"));
        if (imported !== null) yield* Moves.update(moveId, "in", { imported: JSON.stringify({ ...imported, said: [...(imported.said ?? []), key].slice(-SAID_MAX) }) }, now());
      }).pipe(withSql);

    const routes: MoveRoutes = {
      outBegin: (caller, body) =>
        owner(
          caller,
          Effect.gen(function* () {
            const threadId = typeof body === "object" && body !== null ? (body as { threadId?: unknown }).threadId : undefined;
            if (typeof threadId !== "string") return notFound;
            // The same thread already moving to a puller: the same move again (the answer was lost).
            const live = yield* Moves.liveOutOf(threadId).pipe(withSql);
            if (live !== null && live.mode === "pull") return { status: 202, body: { moveId: live.moveId, title: live.title, threadId: live.threadId } };
            if (live !== null) return conflict("moving");
            // Claimed now (quick: the thread is frozen and the move recorded); the bundle is built on
            // a fiber of its own, however long the worktree takes, and fetched by `GET …/<id>`.
            const moveId = randomUUID();
            const claimed = yield* claimOut(sourceDeps, { threadId, moveId, peer: { name: caller.name, hostId: null }, mode: "pull", ...((body as { running?: unknown }).running === true ? { start: { running: true } } : {}) }).pipe(Effect.result);
            if (claimed._tag === "Failure") return conflict(claimed.failure.reason);
            yield* audit("move-begin", caller, { moveId, to: caller.name });
            yield* FiberMap.run(runners, `build:${moveId}`, buildOut(sourceDeps, moveId).pipe(Effect.ignore, Effect.andThen(publish)), { onlyIfMissing: true });
            yield* publish;
            return { status: 202, body: { moveId, title: claimed.success.title, threadId: claimed.success.threadId } };
          }),
        ),
      outStatus: (moveId) =>
        Effect.gen(function* () {
          const row = yield* Moves.get(moveId, "out").pipe(withSql);
          if (row === null || row.mode !== "pull") return notFound;
          if (row.state === "aborted") return conflict(isRefusal(row.error) ? row.error : "refused");
          if (row.state !== "moving") return conflict("refused");
          yield* touch(moveId, "out");
          if (row.manifest === null) return { status: 202, body: { state: "building" } };
          return ok(JSON.parse(row.manifest));
        }),
      outPart: (moveId, part, offset) =>
        Effect.gen(function* () {
          const row = yield* Moves.get(moveId, "out").pipe(withSql);
          const manifest = loadManifest(row);
          if (row === null || row.state !== "moving" || manifest === null) return notFound;
          const declared = manifest.parts.find((p) => p.name === part);
          if (declared === undefined || !Number.isSafeInteger(offset) || offset < 0 || offset > declared.size) return notFound;
          const staging = stagingDir(config.dataDir, "out", moveId);
          const path = part === "repo.bundle" ? join(staging, "repo.bundle") : partPath(staging, part);
          yield* touch(moveId, "out");
          progress.set(`out:${moveId}`, manifest.parts.slice(0, manifest.parts.indexOf(declared)).reduce((n, p) => n + p.size, 0) + offset);
          Effect.runFork(publishSoon);
          return { status: 200, file: { path, offset, length: declared.size - offset } };
        }),
      outCommit: (caller, moveId, body) =>
        owner(
          caller,
          Effect.gen(function* () {
            const row = yield* Moves.get(moveId, "out").pipe(withSql);
            if (row === null || row.mode !== "pull" || row.state === "aborted") return notFound;
            const threadId = typeof body === "object" && body !== null ? (body as { threadId?: unknown }).threadId : undefined;
            const done = yield* commitOut(sourceDeps, moveId, peerFromBody(body, caller.name), typeof threadId === "string" ? threadId : null);
            if (!done) return notFound;
            yield* audit("move-commit", caller, { moveId, to: caller.name });
            progress.delete(`out:${moveId}`);
            yield* publish;
            return ok();
          }),
        ),
      outAbort: (caller, moveId) =>
        owner(
          caller,
          Effect.gen(function* () {
            yield* FiberMap.remove(runners, `build:${moveId}`);
            const aborted = yield* abortOut(sourceDeps, moveId, "refused");
            if (aborted) yield* audit("move-abort", caller, { moveId });
            progress.delete(`out:${moveId}`);
            yield* publish;
            return ok();
          }),
        ),
      outResumed: (moveId) =>
        Effect.gen(function* () {
          const done = yield* resumedOut(sourceDeps, moveId);
          yield* publish;
          return done ? ok() : notFound;
        }),
      signInStart: (caller, body) =>
        byPerson(
          caller,
          Effect.gen(function* () {
            const agent = typeof body === "object" && body !== null ? (body as { agent?: unknown }).agent : undefined;
            if (!isSignInAgent(agent)) return { status: 400 };
            const { account, another } = body as { account?: unknown; another?: unknown };
            if (another === true) {
              const made = yield* anotherAccount(agent);
              return made === null ? { status: 409 } : ok({ ...(yield* signIn.start(agent, made.name)), accountId: made.id });
            }
            return ok(yield* signIn.start(agent, typeof account === "string" ? account : null));
          }),
        ),
      signInGet: (caller, id) => owner(caller, signIn.get(id).pipe(Effect.map((v) => (v === null ? notFound : ok(v))))),
      signInCode: (caller, id, body) =>
        byPerson(
          caller,
          Effect.gen(function* () {
            const code = typeof body === "object" && body !== null ? (body as { code?: unknown }).code : undefined;
            if (typeof code !== "string" || code.length > 4096) return { status: 400 };
            const v = yield* signIn.sendCode(id, code);
            return v === null ? notFound : ok(v);
          }),
        ),
      port: (caller) =>
        caller.isOwner
          ? (raw) =>
              void serveTunnel(
                raw,
                (threadId, port) =>
                  Effect.runPromise(
                    Effect.gen(function* () {
                      const thread = yield* config.chat.threadNow(threadId);
                      return yield* workdirFor(thread.projectId, threadId).pipe(withSql);
                    }),
                  ).then((folder) => connectLocalPort(port, { near: folder.path })),
                () => remoteUsed(),
              )
          : null,
      github: (caller, method, body) => {
        if (config.managed !== true) return Effect.succeed(notFound);
        if (method === "GET") return owner(caller, githubHere.pipe(Effect.map(ok)));
        const given = method === "POST" ? parseGithubSignIn(body) : null;
        if (method !== "DELETE" && given === null) return Effect.succeed({ status: 400 });
        return byPerson(
          caller,
          Effect.gen(function* () {
            const now = yield* given === null ? signOutOfGithub : signInToGithub(given);
            // What GitHub did not give before may be asked for again.
            for (const [key, was] of clones) if (was !== "running") clones.delete(key);
            return ok(now);
          }),
        );
      },
      ready: (caller, agent, account = null) =>
        owner(
          caller,
          agentSignedIn(config.accounts, agent, account).pipe(Effect.map((signedIn) => ok({ signedIn }))),
        ),
      inBegin: (caller, body) =>
        owner(
          caller,
          Effect.gen(function* () {
            const raw = typeof body === "object" && body !== null ? (body as { manifest?: unknown }).manifest : undefined;
            const manifest = Option.getOrNull(decodeManifest(raw));
            if (manifest === null || bundleProblem(manifest) !== null) return conflict("refused");
            const existing = yield* Moves.get(manifest.moveId, "in").pipe(withSql);
            if (existing !== null) {
              if (existing.state !== "fetching") return conflict("refused");
              return ok({ have: yield* haveOf(manifest.moveId, manifest) });
            }
            const staging = stagingDir(config.dataDir, "in", manifest.moveId);
            yield* Effect.promise(() => ensureStaging(staging));
            yield* Effect.promise(() => writeFile(join(staging, "manifest.json"), JSON.stringify(manifest), { mode: 0o600 }));
            yield* Moves.insert({
              moveId: manifest.moveId,
              direction: "in",
              mode: "push",
              threadId: null,
              sourceThreadId: manifest.threads[0]!.id,
              title: manifest.threads[0]!.title,
              peer: manifest.source,
              state: "fetching",
              bytesTotal: manifest.parts.reduce((n, x) => n + x.size, 0),
              manifest: JSON.stringify(manifest),
              now: now(),
            }).pipe(withSql);
            yield* audit("move-begin", caller, { moveId: manifest.moveId, from: manifest.source.name });
            yield* publish;
            return ok({ have: yield* haveOf(manifest.moveId, manifest) });
          }),
        ),
      inPut: (moveId, part, offset, body) =>
        Effect.gen(function* () {
          const row = yield* Moves.get(moveId, "in").pipe(withSql);
          const manifest = loadManifest(row);
          if (row === null || row.state !== "fetching" || manifest === null) {
            body.resume();
            return notFound;
          }
          // Never under a running import (it reads the parts): the uploader backs off and asks again.
          if (importing.has(moveId)) {
            body.resume();
            return { status: 503 };
          }
          const declared = manifest.parts.find((p) => p.name === part);
          if (declared === undefined) {
            body.resume();
            return notFound;
          }
          const path = partPath(stagingDir(config.dataDir, "in", moveId), part);
          const before = manifest.parts.slice(0, manifest.parts.indexOf(declared)).reduce((n, p) => n + p.size, 0);
          const result = yield* Effect.promise(() =>
            appendAt(path, offset, declared.size, body, (n) => {
              progress.set(`in:${moveId}`, (progress.get(`in:${moveId}`) ?? before + offset) + n);
              Effect.runFork(publishSoon);
            }),
          );
          yield* touch(moveId, "in");
          if (result.ok) return ok();
          return { status: 409, body: { reason: "refused", have: { [part]: result.size } } };
        }),
      inImport: (moveId) =>
        Effect.gen(function* () {
          const row = yield* Moves.get(moveId, "in").pipe(withSql);
          const manifest = loadManifest(row);
          if (row === null || manifest === null) return notFound;
          if (row.state === "imported" || row.state === "committed") return ok({ threadId: row.threadId });
          if (row.state === "failed") return conflict(isRefusal(row.error) ? row.error : "refused");
          if (row.state !== "fetching") return conflict("refused");
          // One import per move, on its own fiber: hashing and the git work can outlast any one
          // request, and a repeated request (the source's retry) must never start a second one.
          if (importing.has(moveId)) return { status: 202, body: { state: "importing" } };
          const bad = badParts.get(moveId);
          if (bad !== undefined) {
            badParts.delete(moveId);
            return { status: 409, body: { reason: "refused", have: bad } };
          }
          importing.add(moveId);
          const run = Effect.gen(function* () {
            const staging = stagingDir(config.dataDir, "in", moveId);
            for (const part of manifest.parts) {
              // Nothing was sent for an empty one (a thread with no message yet).
              if (part.size === 0) yield* Effect.promise(() => writeFile(partPath(staging, part.name), "", { mode: 0o600 }));
              const verdict = yield* Effect.promise(() => verifyPart(partPath(staging, part.name), part.size, part.sha256));
              // A corrupt part was deleted: the source uploads it again (the next request hears so).
              if (verdict !== "ok") {
                badParts.set(moveId, yield* haveOf(moveId, manifest));
                return;
              }
            }
            const imported = yield* importBundle(targetDeps, manifest, recordImported(moveId)).pipe(Effect.result);
            if (imported._tag === "Failure") return yield* failIn(moveId, imported.failure.reason);
            progress.delete(`in:${moveId}`);
            yield* publish;
          }).pipe(
            // A bug here ends the move: asked again, it would only fail again, for ever.
            Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.void : failIn(moveId, "failed"))),
            Effect.ensuring(Effect.sync(() => importing.delete(moveId))),
          );
          yield* FiberMap.run(runners, `import:${moveId}`, run, { onlyIfMissing: true });
          return { status: 202, body: { state: "importing" } };
        }),
      inCommit: (caller, moveId) =>
        owner(
          caller,
          Effect.gen(function* () {
            const row = yield* Moves.get(moveId, "in").pipe(withSql);
            if (row === null) return notFound;
            if (row.state === "committed") return ok();
            const imported = importedOf(row);
            if (row.state !== "imported" || imported === null) return notFound;
            yield* finalizeIn(targetDeps, imported);
            yield* Moves.update(moveId, "in", { state: "committed", error: null }, now()).pipe(withSql);
            yield* deliverStart(moveId);
            yield* audit("move-commit", caller, { moveId, from: row.peerName });
            yield* dropStagingIn(config.dataDir, moveId);
            yield* publish;
            return ok();
          }),
        ),
      inAbort: (caller, moveId) =>
        owner(
          caller,
          Effect.gen(function* () {
            // An import still running stops first (its own undo runs), then the row is read again.
            yield* FiberMap.remove(runners, `import:${moveId}`);
            const row = yield* Moves.get(moveId, "in").pipe(withSql);
            if (row === null || row.state === "committed") return ok();
            const imported = importedOf(row);
            if (row.state === "imported" && imported !== null) yield* rollbackIn(targetDeps, imported);
            if (row.state === "fetching" || row.state === "imported") {
              yield* Moves.update(moveId, "in", { state: "aborted" }, now()).pipe(withSql);
              yield* audit("move-abort", caller, { moveId });
            }
            yield* dropStagingIn(config.dataDir, moveId);
            progress.delete(`in:${moveId}`);
            yield* publish;
            return ok();
          }),
        ),
      project: (caller, body) =>
        owner(
          caller,
          Effect.gen(function* () {
            const repo = Option.getOrNull(decodeRepo(body));
            if (repo === null) return { status: 400 };
            const found = yield* findProject(repo).pipe(withSql);
            if (Option.isNone(found) && (body as { clone?: unknown }).clone === true && (yield* cloningOf(repo))) return ok({ known: false, make: true, tips: [], cloning: true });
            return ok({ known: Option.isSome(found), make: targetDeps.projectsFolder !== undefined, tips: Option.isSome(found) ? yield* repoTips(found.value.path) : [] });
          }),
        ),
      inMessage: (caller, moveId, body) =>
        byPerson(
          caller,
          Effect.gen(function* () {
            const { text, stop: stopping, answer: given, late, attachments, sendAt, settings, key } = (body ?? {}) as Record<string, unknown>;
            const files = attachments === undefined ? [] : Option.getOrNull(decodeFiles(attachments));
            const patch = settings === undefined ? null : Option.getOrNull(decodeSettings(settings));
            const answered = Option.getOrNull(decodeAnswer(given));
            const row = yield* Moves.get(moveId, "in").pipe(withSql);
            const says = typeof text === "string" && files !== null && (text.trim() !== "" || files.length > 0);
            if ((!says && stopping !== true && answered === null && patch === null) || row === null || row.state !== "committed" || row.threadId === null) return notFound;
            const threadId = row.threadId;
            if ((yield* Moves.threadMoveState(threadId).pipe(withSql)) !== null) return conflict("moving");
            if (answered !== null) {
              const { requestId, decision, answers, mode, feedback } = answered;
              const said = yield* config.chat
                .respondToApproval(threadId, requestId, decision, { accountId: caller.accountId, name: caller.name, remote: true }, true, answers, { ...(mode === undefined ? {} : { mode }), ...(feedback === undefined ? {} : { feedback }) })
                .pipe(Effect.result);
              // Answered already (in that machine's own window): the next look says so.
              return said._tag === "Failure" && said.failure._tag !== "ApprovalNotPending" ? conflict("refused") : ok();
            }
            if (patch !== null) {
              const { agent, model, effort, permissionMode, sandbox, title } = patch;
              const set = yield* Effect.gen(function* () {
                if (agent !== undefined && model !== undefined) yield* config.chat.setAgent(threadId, { agent, model, effort: effort ?? null, whenDone: true });
                else if (effort !== undefined) yield* config.chat.setEffort(threadId, effort);
                if (permissionMode !== undefined) yield* config.chat.setPermissionMode(threadId, permissionMode);
                // A card that must stay sandboxed stays so: the next look puts that back on the copy too.
                if (sandbox !== undefined && (sandbox === "on" || !(yield* confined(threadId)))) yield* config.chat.setSandbox(threadId, sandbox);
                if (title !== undefined) yield* config.chat.renameThread(threadId, title);
              }).pipe(Effect.result);
              if (set._tag === "Success") return ok();
              return conflict(set.failure._tag === "NotFound" ? "no-agent" : set.failure._tag === "AgentSwitchRefused" || set.failure._tag === "ThreadBusy" ? "busy" : "failed");
            }
            if (!says) {
              yield* config.chat.interruptTurn(threadId);
              return ok();
            }
            const ids = files.map((f) => f.id);
            const imported = importedOf(row);
            const keyed = typeof key === "string" && key.length <= 100 ? key : null;
            if (keyed !== null && imported?.said?.includes(keyed) === true) return ok();
            const noted = Effect.suspend(() => (keyed === null ? Effect.void : noteSaid(moveId, keyed)));
            if (files.length > 0 && imported !== null) {
              // Told back as the files the other machine has (`newsOf`).
              const sentIds = { ...imported.sentIds, ...Object.fromEntries(files.map((f) => [f.id, f.as])) };
              yield* Moves.update(moveId, "in", { imported: JSON.stringify({ ...imported, sentIds }) }, now()).pipe(withSql);
            }
            // Queued on the other machine while the thread moved: it only takes its place, whatever holds the queue back.
            if (late === true) return (yield* config.chat.queueMessage(threadId, text, ids).pipe(Effect.tap(noted), Effect.uninterruptible, Effect.result))._tag === "Success" ? ok() : conflict("failed");
            // Continue pressed twice: the same words still waiting are not said again.
            const waits = yield* Queued.list(threadId).pipe(withSql);
            if (ids.length > 0 || !waits.some((q) => q.text === text && q.attachments.length === 0)) {
              const sent = yield* config.chat.queueMessage(threadId, text, ids, undefined, undefined, typeof sendAt === "string" ? sendAt : undefined).pipe(Effect.tap(noted), Effect.uninterruptible, Effect.result);
              if (sent._tag === "Failure") return conflict("failed");
            }
            // A queue paused by a turn that failed or was stopped has nobody at that machine to lift it; one that
            // waits for its own time keeps it.
            const pause = yield* Queued.pauseOf(threadId).pipe(withSql);
            if (pause !== undefined && "reason" in pause) yield* config.chat.sendQueuedNow(threadId).pipe(Effect.ignore);
            return ok();
          }),
        ),
      inArtifact: (caller, moveId, id, version) =>
        owner(
          caller,
          Effect.gen(function* () {
            const store = config.artifacts;
            const threadId = yield* cameHere(moveId, true);
            if (store === undefined || threadId === null || !(yield* store.marks(threadId)).some((m) => m.id === id)) return notFound;
            const copy = yield* store.copyOf(id, version);
            return copy === null ? notFound : ok(yield* encodeCopy(copy));
          }).pipe(Effect.orElseSucceed(() => conflict("failed"))),
        ),
      inArtifactPut: (caller, moveId, body) =>
        owner(
          caller,
          Effect.gen(function* () {
            const store = config.artifacts;
            const given = Option.getOrNull(decodePost(body));
            // A link is let go of also once the thread left.
            const threadId = yield* cameHere(moveId, given !== null && "share" in given && given.share === null);
            if (store === undefined || threadId === null || given === null) return notFound;
            if ("copy" in given) {
              const project = (yield* sql<{ id: string }>`SELECT project_id AS id FROM threads WHERE id = ${threadId}`)[0];
              if (project === undefined) return notFound;
              yield* store.receive(given.copy, { projectId: project.id, threadId }, false);
              return ok();
            }
            if (!(yield* store.marks(threadId)).some((m) => m.id === given.id)) return notFound;
            yield* store.setShare(given.id, given.share);
            return ok();
          }).pipe(Effect.orElseSucceed(() => conflict("failed"))),
        ),
      inStatus: (moveId, after) =>
        Effect.gen(function* () {
          const row = yield* Moves.get(moveId, "in").pipe(withSql);
          const manifest = loadManifest(row);
          if (row === null || manifest === null) return notFound;
          const news = after === undefined || row.state !== "committed" || row.threadId === null ? undefined : yield* newsOf(row.threadId, importedOf(row), after);
          return ok({ state: row.state, resumed: row.resumed, have: row.state === "fetching" ? yield* haveOf(moveId, manifest) : {}, ...(news === undefined ? {} : { news }) });
        }),
    };

    // ---- the first resumed turn ---------------------------------------------------------------
    /** Pull: tells the source its worktree may go (retried by the sweep until it answers). */
    const tellResumed = (row: Moves.MoveRow) =>
      Effect.scoped(
        Effect.gen(function* () {
          if (row.mode !== "pull" || row.peerHostId === null) return;
          const p = yield* config.peer(row.peerHostId).pipe(Effect.orElseSucceed(() => null));
          if (p === null) return;
          yield* Effect.addFinalizer(() => Effect.sync(p.release));
          const answer = yield* tryPromise(() => p.json("POST", `/thread-move/out/${row.moveId}/resumed`)).pipe(Effect.option);
          if (Option.isSome(answer) && (answer.value.status === 204 || answer.value.status === 404)) {
            yield* Moves.update(row.moveId, "in", { worktreeRemoved: true }, now()).pipe(withSql);
            yield* publish;
          }
        }),
      ).pipe(Effect.catchCause(() => Effect.void));

    const onTurnCompleted = (threadId: string) =>
      Effect.gen(function* () {
        // The one-time note has done its work.
        yield* Moves.setAgentNote(threadId, null).pipe(withSql);
        const row = yield* Moves.inOf(threadId).pipe(withSql);
        if (row === null || row.state !== "committed" || row.resumed) return;
        yield* Moves.update(row.moveId, "in", { resumed: true }, now()).pipe(withSql);
        yield* FiberMap.run(runners, `resumed:${row.moveId}`, tellResumed({ ...row, resumed: true }), { onlyIfMissing: true });
      }).pipe(Effect.catchCause(() => Effect.void));

    yield* config.chat.activity.pipe(
      Stream.runForEach((a) => (a.type === "turn-ended" && a.outcome === "completed" ? onTurnCompleted(a.threadId) : Effect.void)),
      Effect.forkScoped,
    );

    // The note for the moved thread's next turns: where it came from, and (when the session could
    // not be resumed and the thread starts fresh) the recent exchanges as a handoff.
    config.chat.addTurnPrompt(({ threadId }) =>
      Effect.gen(function* () {
        const rows = yield* sql<{ note: string | null; session: string | null }>`SELECT agent_note AS note, agent_session_id AS session FROM threads WHERE id = ${threadId}`;
        const raw = rows[0]?.note ?? null;
        if (raw === null) return {};
        const parsed = JSON.parse(raw) as { note?: unknown; handoff?: unknown };
        const note = typeof parsed.note === "string" ? parsed.note : "";
        const handoff = typeof parsed.handoff === "string" && parsed.handoff !== "" && rows[0]?.session === null ? `\n\nThe previous session could not be resumed. The recent conversation:\n${parsed.handoff}` : "";
        return note === "" ? {} : { systemPromptAppend: `${note}${handoff}` };
      }).pipe(Effect.orElseSucceed(() => ({}))),
    );

    // ---- boot: holds, unfinished moves, the sweep ----------------------------------------------
    const held = yield* sql<{ id: string; state: string }>`SELECT id, move_state AS state FROM threads WHERE move_state IS NOT NULL`.pipe(Effect.orDie);
    for (const t of held) {
      if (t.state === "moving" || t.state === "moved" || t.state === "arriving") yield* config.chat.setMoveHold(t.id, t.state);
    }
    const resumeAll = Effect.gen(function* () {
      for (const row of yield* Moves.list().pipe(withSql)) {
        if (row.peerHostId === null) continue;
        if (row.direction === "in" && row.mode === "pull" && (row.state === "fetching" || row.state === "imported")) {
          yield* FiberMap.run(runners, `in:${row.moveId}`, runPull(row.moveId, row.peerHostId), { onlyIfMissing: true });
        }
        if (row.direction === "out" && row.mode === "push" && (row.state === "moving" || (row.state === "committed" && !row.worktreeRemoved) || (row.state === "done" && row.follow))) {
          // This process has not cut its turn: the restart did.
          const start = Moves.startOf(row);
          if (row.state === "moving" && start?.running === true && start.stopped === undefined && !(yield* FiberMap.has(runners, `out:${row.moveId}`))) {
            yield* Moves.update(row.moveId, "out", { start: JSON.stringify({ ...start, stopped: true }) }, now()).pipe(withSql);
          }
          yield* FiberMap.run(runners, `out:${row.moveId}`, runPush(row.moveId, row.peerHostId), { onlyIfMissing: true });
        }
        if (row.direction === "out" && row.mode === "push" && row.state === "aborted" && row.peerAbort) {
          yield* FiberMap.run(runners, `abort:${row.moveId}`, tellAbort(row.moveId, row.peerHostId), { onlyIfMissing: true });
        }
        if (row.direction === "in" && row.mode === "pull" && row.state === "committed" && row.resumed && !row.worktreeRemoved) {
          yield* FiberMap.run(runners, `resumed:${row.moveId}`, tellResumed(row), { onlyIfMissing: true });
        }
      }
      // What came with a thread, and was not sent before this machine went down.
      for (const row of yield* Moves.list().pipe(withSql)) if (row.direction === "in" && row.start !== null) yield* deliverStart(row.moveId);
    });
    const sweep = Effect.gen(function* () {
      for (const row of yield* Moves.list().pipe(withSql)) {
        // A pull's bundle whose build died with the process: the puller hears "failed".
        if (row.direction === "out" && row.mode === "pull" && row.state === "moving" && row.manifest === null && !(yield* FiberMap.has(runners, `build:${row.moveId}`))) {
          yield* abortOut(sourceDeps, row.moveId, "failed");
          yield* audit("move-abort", null, { moveId: row.moveId, reason: "build-lost" });
        }
        // Imported here, and the source never said commit or abort for a day (wiped, unpaired, never
        // back): the threads are kept, usable here. A copy that may also live on there beats a
        // thread that lives nowhere; nothing is ever rolled back without the source's own abort.
        if (row.direction === "in" && row.state === "imported" && now() - row.updatedAt > STALE_MS) {
          const imported = importedOf(row);
          yield* FiberMap.remove(runners, `in:${row.moveId}`);
          if (imported !== null) yield* finalizeIn(targetDeps, imported);
          yield* Moves.update(row.moveId, "in", { state: "committed", error: "kept", start: null }, now()).pipe(withSql);
          yield* dropStagingIn(config.dataDir, row.moveId);
          yield* audit("move-commit", null, { moveId: row.moveId, reason: "kept-stale" });
        }
        if (row.direction === "out" && row.mode === "pull" && row.state === "moving" && now() - row.updatedAt > STALE_MS) {
          yield* abortOut(sourceDeps, row.moveId, "failed");
          yield* audit("move-abort", null, { moveId: row.moveId, reason: "stale" });
        }
      }
      yield* resumeAll;
      yield* publish;
    }).pipe(Effect.catchCause(() => Effect.void));
    yield* sweep.pipe(Effect.andThen(Effect.forever(sleep(SWEEP_EVERY_MS).pipe(Effect.andThen(sweep)))), Effect.forkScoped);

    // AFT-645: this machine's side of a sign-in started from another; then the asking side's proxy.
    const failedSignIn = (agent: SignInAgent, failure: RemoteSignInFailure, id = ""): RemoteSignIn => ({ id, agent, state: "failed", url: null, deviceCode: null, failure, detail: null });
    const askPeer = (hostId: string, agent: SignInAgent, id: string, method: string, path: string, body?: unknown) =>
      Effect.gen(function* () {
        const p = yield* config.peer(hostId);
        if (p === null) return failedSignIn(agent, "offline", id);
        const answer = yield* tryPromise(() => p.json(method, path, body)).pipe(Effect.timeout("30 seconds"), Effect.option, Effect.ensuring(Effect.sync(p.release)));
        if (Option.isNone(answer)) return failedSignIn(agent, "offline", id);
        const { status, body: got } = answer.value;
        // A host too old for these routes answers a bare 404 to every one of them.
        if (status === 404) return failedSignIn(agent, id === "" ? "unsupported" : "gone", id);
        const decoded = Schema.decodeUnknownOption(RemoteSignIn)(got);
        return status === 200 && Option.isSome(decoded) ? decoded.value : failedSignIn(agent, "unsupported", id);
      });
    const startSignIn: ThreadMoveShape["startSignIn"] = (hostId, agent, { threadId, another, account: named } = {}) =>
      Effect.gen(function* () {
        const of = threadId === undefined ? null : yield* agentOf(threadId);
        const account = named ?? (of?.agent === agent ? of.account : null);
        const s = yield* askPeer(hostId, agent, "", "POST", AGENT_SIGN_IN_PATH, { agent, ...(another === true ? { another } : account === null ? {} : { account }) });
        // Not reached, so it could not say: a named account most likely has a folder of its own there.
        return s.failure === "offline" && account !== null && loginInConfigDir(agent) ? { ...s, ownConfig: true } : s;
      });
    const getSignIn: ThreadMoveShape["getSignIn"] = (hostId, signInId) =>
      MOVE_ID.test(signInId) ? askPeer(hostId, "claude", signInId, "GET", `${AGENT_SIGN_IN_PATH}/${signInId}`) : Effect.succeed(failedSignIn("claude", "gone", signInId));
    const sendSignInCode: ThreadMoveShape["sendSignInCode"] = (hostId, signInId, code) =>
      MOVE_ID.test(signInId) ? askPeer(hostId, "claude", signInId, "POST", `${AGENT_SIGN_IN_PATH}/${signInId}/code`, { code }) : Effect.succeed(failedSignIn("claude", "gone", signInId));
    const github: ThreadMoveShape["github"] = (hostId, what) =>
      Effect.gen(function* () {
        const none: HostGithub = { state: "unavailable", account: null };
        // A team's host runs its members' agents too: nobody's GitHub goes there.
        if (config.ownCloud === undefined || !(yield* config.ownCloud(hostId))) return none;
        const mine = what === "connect" ? yield* readGithubSignIn : null;
        if (typeof mine === "string") return { state: "signed-out" as const, account: null, failure: mine };
        const p = yield* config.peer(hostId);
        const lost: HostGithub = what === "get" ? none : { state: what === "connect" ? "signed-out" : "connected", account: null, failure: "failed" };
        if (p === null) return lost;
        const answer = yield* tryPromise(() => p.json(what === "get" ? "GET" : what === "connect" ? "POST" : "DELETE", HOST_GITHUB_PATH, mine ?? undefined)).pipe(
          Effect.timeout("60 seconds"),
          Effect.option,
          Effect.ensuring(Effect.sync(p.release)),
        );
        const now = Option.isSome(answer) && answer.value.status === 200 ? Schema.decodeUnknownOption(HostGithub)(answer.value.body) : Option.none<HostGithub>();
        return Option.getOrElse(now, () => lost);
      });
    const agentSignIns: ThreadMoveShape["agentSignIns"] = (hostId) =>
      Effect.gen(function* () {
        const p = yield* config.peer(hostId);
        if (p === null) return SIGN_IN_AGENTS.map((agent) => ({ agent, signedIn: null }));
        return yield* Effect.forEach(SIGN_IN_AGENTS, (agent) =>
          tryPromise(() => p.json("GET", `${THREAD_MOVE_READY_PATH}?agent=${agent}`)).pipe(
            Effect.timeout("30 seconds"),
            Effect.option,
            Effect.map((a) => {
              const signedIn = Option.isSome(a) && a.value.status === 200 ? (a.value.body as { signedIn?: unknown } | null)?.signedIn : undefined;
              return { agent, signedIn: typeof signedIn === "boolean" ? signedIn : null };
            }),
          ),
        ).pipe(Effect.ensuring(Effect.sync(p.release)));
      });

    return {
      continueHere,
      bringBack,
      message,
      elsewhere,
      terminalThere,
      watchThere,
      browser,
      takeBack,
      stop,
      answer,
      moveTo,
      cancel,
      watch: SubscriptionRef.changes(views),
      routes,
      receiving: Moves.list().pipe(
        withSql,
        Effect.map((rows) => [...clones.values()].includes("running") || rows.some((r) => (r.direction === "in" ? r.state === "fetching" || r.state === "imported" : r.mode === "pull" && r.state === "moving") && now() - r.updatedAt < RECEIVING_MS)),
        Effect.catchCause(() => Effect.succeed(false)),
      ),
      stayOn: (hostId) => Moves.stayOn(hostId, now()).pipe(withSql, Effect.andThen(publish)),
      startSignIn,
      getSignIn,
      sendSignInCode,
      github,
      agentSignIns,
    } satisfies ThreadMoveShape;
  });

export const threadMoveLayer = (config: ThreadMoveConfig) => Layer.effect(ThreadMoveService, makeThreadMove(config));

/** Keeps `Fiber` imported for callers that interrupt a runner directly (tests). */
export type RunnerFiber = Fiber.Fiber<void>;
