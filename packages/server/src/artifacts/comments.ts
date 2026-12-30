import { randomUUID } from "node:crypto";
import {
  type Actor,
  type AgentId,
  type Artifact,
  ArtifactFailed,
  cleanTarget,
  DEFAULT_MODEL_ID,
  DESIGN_NOBODY,
  DESIGN_NOTE_MAX,
  type DesignComment,
  type DesignCommentMessage,
  type DesignComments,
  type DesignFollower,
  type DesignScreen,
  DesignTarget,
  designNoteOf,
  designNoteText,
  pageOf,
  pageOfPlace,
  pagesOf,
  targetText,
} from "@aftermath/contracts";
import { Clock, Effect, Option, PubSub, Schema, Semaphore, Stream } from "effect";
import { SqlClient } from "effect/sql";
import * as Events from "../db/events.js";
import * as Threads from "../db/threads.js";
import type { ChatServiceShape } from "../chat/chat-service.js";
import type { ArtifactsShape } from "./service.js";

/*
 * Comments on a design (migration 0099). A comment is stored, then sent to the design's chat as an
 * owner message (`design-notes.ts`), on the agent that follows the design: the chat switches to
 * that agent as the owner's own switch does, and a busy chat queues it. The turn's last message is
 * the reply. The owner resolves; agents may read, reply and resolve through their tools.
 */

type Chat = Pick<ChatServiceShape, "sendMessage" | "queueMessage" | "setAgent" | "getAgents" | "activity">;

export interface DesignCommentsShape {
  readonly watch: (id: string) => Stream.Stream<DesignComments, ArtifactFailed>;
  readonly list: (id: string) => Effect.Effect<DesignComments, ArtifactFailed>;
  readonly setFollower: (id: string, follower: DesignFollower) => Effect.Effect<void, ArtifactFailed>;
  readonly add: (input: {
    readonly id: string;
    readonly screenId: string;
    readonly x: number;
    readonly y: number;
    readonly target: DesignTarget | null;
    readonly text: string;
  }) => Effect.Effect<string, ArtifactFailed>;
  /** `agent` null: the owner's reply, which goes to the follower too. */
  readonly reply: (commentId: string, agent: AgentId | null, text: string, version?: number | null) => Effect.Effect<void, ArtifactFailed>;
  readonly resolve: (commentId: string, resolved: boolean) => Effect.Effect<void, ArtifactFailed>;
  readonly send: (commentId: string) => Effect.Effect<void, ArtifactFailed>;
  readonly request: (input: { readonly id: string; readonly screenId: string; readonly target: DesignTarget | null; readonly more?: ReadonlyArray<{ readonly screenId: string; readonly target: DesignTarget }>; readonly text: string }) => Effect.Effect<void, ArtifactFailed>;
  /** The agent a chat runs on. */
  readonly agentOf: (threadId: string) => Effect.Effect<AgentId, ArtifactFailed>;
  /** Puts each finished turn's last message under the comment it answers. Runs until interrupted. */
  readonly follow: Effect.Effect<void>;
  /** One such turn, also one that ended on the machine its thread works on. */
  readonly ended: (turn: { readonly threadId: string; readonly turnId: string; readonly outcome: "completed" | "failed" | "interrupted" }) => Effect.Effect<void>;
}

interface CommentRow {
  readonly id: string;
  readonly artifactId: string;
  readonly number: number;
  readonly screenId: string;
  readonly screenName: string;
  readonly x: number;
  readonly y: number;
  readonly target: string | null;
  readonly sent: number;
  readonly resolved: number;
}
interface MessageRow {
  readonly id: string;
  readonly commentId: string;
  readonly agent: AgentId | null;
  readonly text: string;
  readonly version: number | null;
  readonly createdMs: number;
}
const COMMENT = `id, artifact_id AS "artifactId", number, screen_id AS "screenId", screen_name AS "screenName", x, y, target, sent, resolved`;
const decodeTarget = Schema.decodeUnknownOption(Schema.fromJsonString(DesignTarget));
const fail = (reason: ArtifactFailed["reason"]) => Effect.fail(new ArtifactFailed({ reason }));
const LOCAL_ACTOR: Actor | undefined = undefined;
/** As far from the middle of a page as a comment goes. */
const PAGE_EDGE = 1_000_000;

/** `right of Cart`: a place among screens, by the nearest one; null without any. */
export const besideIn = (screens: ReadonlyArray<Pick<DesignScreen, "name" | "x" | "y" | "width" | "height">>, at: { readonly x: number; readonly y: number }): string | null => {
  const near = screens
    .map((s) => ({ s, dx: at.x < s.x ? at.x - s.x : Math.max(0, at.x - s.x - s.width), dy: at.y < s.y ? at.y - s.y : Math.max(0, at.y - s.y - s.height) }))
    .sort((a, b) => Math.hypot(a.dx, a.dy) - Math.hypot(b.dx, b.dy))[0];
  if (near === undefined) return null;
  const { s, dx, dy } = near;
  return `${dx === 0 && dy === 0 ? "on" : Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? "right of" : "left of") : dy > 0 ? "below" : "above"} ${s.name}`;
};

export const makeDesignComments = (opts: {
  readonly sql: SqlClient.SqlClient;
  readonly artifacts: Pick<ArtifactsShape, "get" | "canvas" | "drawnIn">;
  readonly chat: Chat;
}): Effect.Effect<DesignCommentsShape> =>
  Effect.gen(function* () {
    const { sql, artifacts, chat } = opts;
    const changes = yield* PubSub.unbounded<string>();
    const changed = (artifactId: string) => PubSub.publish(changes, artifactId).pipe(Effect.asVoid);
    const sending = Semaphore.makeUnsafe(1);
    const db = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>): Effect.Effect<A, ArtifactFailed> =>
      effect.pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.catchCause(() => fail("db")));

    const designOf = (id: string) =>
      artifacts.get(id).pipe(Effect.flatMap(({ artifact }) => (artifact.kind === "design" ? Effect.succeed(artifact) : fail("not-found"))));
    const rowOf = (commentId: string) =>
      db(sql.unsafe<CommentRow>(`SELECT ${COMMENT} FROM design_comments WHERE id = ?`, [commentId])).pipe(
        Effect.flatMap((rows) => (rows[0] === undefined ? fail("not-found") : Effect.succeed(rows[0]))),
      );
    const threadOf = (artifact: Artifact) =>
      artifact.threadId === null ? Effect.succeed(undefined) : db(Threads.get(artifact.threadId)).pipe(Effect.map(Option.getOrUndefined));
    const followerOf = (artifact: Artifact) =>
      Effect.gen(function* () {
        const thread = yield* threadOf(artifact);
        if (thread === undefined) return DESIGN_NOBODY;
        const rows = yield* db(sql<{ follower: DesignFollower }>`SELECT follower FROM design_followers WHERE artifact_id = ${artifact.id}`);
        return rows[0]?.follower ?? thread.agent;
      });

    const list: DesignCommentsShape["list"] = (id) =>
      Effect.gen(function* () {
        const follower = yield* followerOf(yield* designOf(id));
        const rows = yield* db(sql.unsafe<CommentRow>(`SELECT ${COMMENT} FROM design_comments WHERE artifact_id = ? ORDER BY number`, [id]));
        const messages = yield* db(
          sql<MessageRow>`SELECT m.id, m.comment_id AS "commentId", m.agent, m.text, m.version, m.created_at AS "createdMs"
            FROM design_comments c JOIN design_comment_messages m ON m.comment_id = c.id WHERE c.artifact_id = ${id} ORDER BY m.rowid`,
        );
        const under = new Map<string, DesignCommentMessage[]>();
        for (const { commentId, ...m } of messages) under.set(commentId, [...(under.get(commentId) ?? []), m]);
        return {
          follower,
          comments: rows.map((r): DesignComment => ({
            id: r.id,
            number: Number(r.number),
            screenId: r.screenId,
            screenName: r.screenName,
            x: r.x,
            y: r.y,
            target: r.target === null ? null : Option.getOrNull(decodeTarget(r.target)),
            sent: r.sent !== 0,
            resolved: r.resolved !== 0,
            messages: under.get(r.id) ?? [],
          })),
        };
      });

    const watch: DesignCommentsShape["watch"] = (id) =>
      Stream.unwrap(
        // Subscribed before the first read, so no change falls between them.
        Effect.map(PubSub.subscribe(changes), (subscription) =>
          Stream.concat(Stream.succeed(id), Stream.fromSubscription(subscription).pipe(Stream.filter((changedId) => changedId === id))).pipe(Stream.mapEffect(() => list(id))),
        ),
      );

    /** The design's chat gets the message, on `agent` when given: now, or once its turn is done. */
    const deliver = (threadId: string, text: string, agent: AgentId | null) =>
      Effect.gen(function* () {
        const thread = Option.getOrUndefined(yield* db(Threads.get(threadId)));
        if (thread === undefined) return yield* fail("not-sent");
        if (agent !== null && agent !== thread.agent) {
          const models = chat.getAgents().find((a) => a.id === agent)?.models ?? [];
          const model = models.some((m) => m.id === DEFAULT_MODEL_ID) ? DEFAULT_MODEL_ID : models[0]?.id;
          if (model === undefined) return yield* fail("not-sent");
          yield* chat.setAgent(threadId, { agent, model, whenDone: true });
        }
        yield* chat.sendMessage(threadId, text, [], LOCAL_ACTOR, true).pipe(Effect.catchTag("ThreadBusy", () => chat.queueMessage(threadId, text, [], LOCAL_ACTOR, true)));
      }).pipe(
        Effect.catchCause(() => fail("not-sent")),
        sending.withPermits(1),
      );

    /** Sends the comment's last message to the follower; does nothing when nobody follows. */
    const send = (commentId: string) =>
      Effect.gen(function* () {
        const row = yield* rowOf(commentId);
        const artifact = yield* designOf(row.artifactId);
        const follower = yield* followerOf(artifact);
        if (follower === DESIGN_NOBODY || artifact.threadId === null) return;
        const said = yield* db(sql<{ text: string; agent: string | null }>`SELECT text, agent FROM design_comment_messages WHERE comment_id = ${commentId} ORDER BY rowid`);
        const last = said.findLast((m) => m.agent === null);
        if (last === undefined) return;
        const target = row.target === null ? null : Option.getOrNull(decodeTarget(row.target));
        const text = designNoteText({
          artifactId: artifact.id,
          screenId: row.screenId,
          commentId,
          // On a page's empty canvas there is no element: where it is instead.
          selector: pageOfPlace(row.screenId) === null ? (target?.selector ?? "") : `${row.x} ${row.y}`,
          label: `${said.length === 1 ? "Comment" : "Reply to comment"} ${row.number} on ${row.screenName}${target === null ? "" : `, ${targetText(target)}`}`,
          text: last.text,
        });
        yield* deliver(artifact.threadId, text, follower);
        yield* db(sql`UPDATE design_comments SET sent = 1 WHERE id = ${commentId}`);
      }).pipe(Effect.ensuring(rowOf(commentId).pipe(Effect.flatMap((r) => changed(r.artifactId)), Effect.ignore)));

    const cleanText = (text: string) => text.trim().slice(0, DESIGN_NOTE_MAX);
    const insertMessage = (commentId: string, agent: AgentId | null, text: string, version: number | null) =>
      Effect.flatMap(
        Clock.currentTimeMillis,
        (now) => sql`INSERT INTO design_comment_messages (id, comment_id, agent, text, version, created_at) VALUES (${randomUUID()}, ${commentId}, ${agent}, ${text}, ${version}, ${now})`,
      );

    const screenOf = (artifact: Artifact, screenId: string) =>
      artifacts.canvas(artifact.id, artifact.version).pipe(
        Effect.map((all) => all.screens.find((s) => s.id === screenId)),
        Effect.flatMap((s) => (s === undefined ? fail("not-found") : Effect.succeed(s))),
      );

    /** What a comment is pinned to: a screen and a place within it, or a page and any place on it. */
    const pinnedTo = (artifact: Artifact, input: { readonly screenId: string; readonly x: number; readonly y: number }) =>
      Effect.gen(function* () {
        const onPage = pageOfPlace(input.screenId);
        const within = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
        if (onPage === null) {
          const s = yield* screenOf(artifact, input.screenId);
          return { id: s.id, name: s.name, x: within(input.x, 0, s.width), y: within(input.y, 0, s.height), page: false };
        }
        const canvas = yield* artifacts.canvas(artifact.id, artifact.version);
        const page = pagesOf(canvas).find((p) => p.id === onPage);
        if (page === undefined) return yield* fail("not-found");
        const at = { x: Math.round(within(input.x, -PAGE_EDGE, PAGE_EDGE)), y: Math.round(within(input.y, -PAGE_EDGE, PAGE_EDGE)) };
        const beside = besideIn(canvas.screens.filter((s) => s.hidden !== true && pageOf(canvas, s) === page.id), at);
        return { id: input.screenId, name: beside === null ? page.name : `${page.name}, ${beside}`, ...at, page: true };
      });

    const ended: DesignCommentsShape["ended"] = (a) =>
      Effect.gen(function* () {
        const said = yield* db(
          sql<{ text: string | null }>`SELECT json_extract(body, '$.text') AS text FROM messages
            WHERE type = 'user-message' AND thread_id = ${a.threadId} AND turn_id = ${a.turnId} LIMIT 1`,
        );
        const note = designNoteOf(said[0]?.text ?? "");
        if (note?.commentId === undefined) return;
        const commentId = note.commentId;
        const row = yield* rowOf(commentId);
        const count = yield* db(sql<{ unanswered: number }>`SELECT SUM(agent IS NULL) - SUM(agent IS NOT NULL) AS unanswered FROM design_comment_messages WHERE comment_id = ${commentId}`);
        const unanswered = Number(count[0]?.unanswered ?? 0) > 0;
        const thread = Option.getOrUndefined(yield* db(Threads.get(a.threadId)));
        // Not when it replied through its tool already.
        if (unanswered && a.outcome === "completed") {
          const text = yield* db(Events.lastReplyOfTurn(a.threadId, a.turnId));
          const agent = yield* db(sql<{ agent: AgentId }>`SELECT json_extract(body, '$.agent') AS agent FROM messages
            WHERE type = 'turn-started' AND thread_id = ${a.threadId} AND turn_id = ${a.turnId} LIMIT 1`);
          const by = agent[0]?.agent ?? thread?.agent;
          if (by !== undefined) yield* db(insertMessage(commentId, by, cleanText(text ?? "Done."), artifacts.drawnIn(row.artifactId, a.turnId)));
        } else if (a.outcome !== "completed") {
          // Stopped or failed: the canvas offers to send it again.
          yield* db(sql`UPDATE design_comments SET sent = 0 WHERE id = ${commentId}`);
        }
        yield* changed(row.artifactId);
      }).pipe(Effect.catchCause(() => Effect.void));

    return {
      watch,
      list,
      setFollower: (id, follower) =>
        Effect.gen(function* () {
          yield* designOf(id);
          yield* db(sql`INSERT INTO design_followers (artifact_id, follower) VALUES (${id}, ${follower}) ON CONFLICT(artifact_id) DO UPDATE SET follower = ${follower}`);
          yield* changed(id);
        }),
      add: (input) =>
        Effect.gen(function* () {
          const artifact = yield* designOf(input.id);
          const pinned = yield* pinnedTo(artifact, input);
          const text = cleanText(input.text);
          if (text === "") return yield* fail("not-found");
          const commentId = randomUUID();
          const target = input.target === null || pinned.page ? null : JSON.stringify(cleanTarget(input.target));
          yield* db(
            sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`INSERT INTO design_comments (id, artifact_id, number, screen_id, screen_name, x, y, target)
                  VALUES (${commentId}, ${artifact.id}, (SELECT COALESCE(MAX(number), 0) + 1 FROM design_comments WHERE artifact_id = ${artifact.id}),
                    ${pinned.id}, ${pinned.name}, ${pinned.x}, ${pinned.y}, ${target})`;
                yield* insertMessage(commentId, null, text, null);
              }),
            ),
          );
          yield* changed(artifact.id);
          // Kept whatever happens to the send: the canvas offers to send it again.
          yield* send(commentId).pipe(Effect.ignore);
          return commentId;
        }),
      reply: (commentId, agent, said, version = null) =>
        Effect.gen(function* () {
          const row = yield* rowOf(commentId);
          const text = cleanText(said);
          if (text === "") return;
          yield* db(
            sql.withTransaction(
              Effect.gen(function* () {
                yield* insertMessage(commentId, agent, text, version);
                if (agent === null) yield* sql`UPDATE design_comments SET sent = 0, resolved = 0 WHERE id = ${commentId}`;
              }),
            ),
          );
          yield* changed(row.artifactId);
          if (agent === null) yield* send(commentId).pipe(Effect.ignore);
        }),
      resolve: (commentId, resolved) =>
        Effect.gen(function* () {
          const row = yield* rowOf(commentId);
          yield* db(sql`UPDATE design_comments SET resolved = ${resolved ? 1 : 0} WHERE id = ${commentId}`);
          yield* changed(row.artifactId);
        }),
      send,
      request: (input) =>
        Effect.gen(function* () {
          const artifact = yield* designOf(input.id);
          const screen = yield* screenOf(artifact, input.screenId);
          const text = cleanText(input.text);
          if (artifact.threadId === null || text === "") return yield* fail("not-sent");
          const target = input.target === null ? null : cleanTarget(input.target);
          const more = yield* Effect.forEach(input.more ?? [], (m) => screenOf(artifact, m.screenId).pipe(Effect.map((s) => ({ screenId: s.id, selector: cleanTarget(m.target).selector }))));
          yield* deliver(
            artifact.threadId,
            designNoteText({
              artifactId: artifact.id,
              screenId: screen.id,
              selector: target?.selector ?? "",
              ...(more.length === 0 ? {} : { more }),
              label: `${target === null ? screen.name : `${targetText(target)} in ${screen.name}`}${more.length === 0 ? "" : ` and ${more.length} more`}`,
              text,
            }),
            null,
          );
        }),
      agentOf: (threadId) => db(Threads.get(threadId)).pipe(Effect.flatMap((t) => (Option.isSome(t) ? Effect.succeed(t.value.agent) : fail("not-found")))),
      follow: chat.activity.pipe(
        Stream.filter((a) => a.type === "turn-ended"),
        Stream.runForEach(ended),
      ),
      ended,
    };
  });
