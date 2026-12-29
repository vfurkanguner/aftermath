import { open } from "node:fs/promises";
import { join } from "node:path";
import { AftermathRpcs, AttachmentRejected, type MoveSettings, type MoveSettingsPatch, ThreadMoveRefused, UPLOAD_CHUNK_BYTES } from "@aftermath/contracts";
import { Effect, Schema } from "effect";
import { Rpc } from "effect/rpc";
import { SqlClient } from "effect/sql";
import type { PeerHttp } from "./client.js";

/*
 * Doing something on the machine a thread works on: one of the app's own RPCs run there over the
 * paired link, and the files of a message sent there.
 */

/** Commands about a thread's turns, queue and jobs: run there, on a host woken for it. */
export const THERE_TAGS: ReadonlySet<string> = new Set(["UndoTurn", "SumUpThread", "EditMessage", "RemoveQueuedMessage", "TakeQueuedMessage", "SendQueuedNow", "StopSubagent", "StopBackgroundJob"]);
/** Read there, but never a reason to wake it: what was read last shows while it sleeps. */
export const LOOK_TAGS: ReadonlySet<string> = new Set(["GetDiffSummary", "GetDiff"]);
/** Set on the copy here at once, and there as soon as it is reached. */
export const SETTING_TAGS: ReadonlySet<string> = new Set(["SetPermissionMode", "SetThreadEffort", "SetThreadAgent", "RenameThread"]);

const CALL_TIMEOUT = "2 minutes";
const refused = (reason: "offline" | "refused") => new ThreadMoveRefused({ reason });

/** Runs `rpc` there: its own result, or its own typed failure. */
export const callThere = (peer: Pick<PeerHttp, "rpc">, rpc: Rpc.AnyWithProps, payload: unknown): Effect.Effect<unknown, unknown> =>
  Effect.gen(function* () {
    const wire = yield* Schema.encodeUnknownEffect(Schema.toCodecJson(rpc.payloadSchema))(payload).pipe(Effect.mapError(() => refused("refused")));
    const answer = yield* Effect.tryPromise({ try: () => peer.rpc(rpc._tag, wire), catch: () => refused("offline") }).pipe(
      Effect.timeoutOption(CALL_TIMEOUT),
      Effect.flatMap((a) => (a._tag === "None" ? Effect.fail(refused("offline")) : Effect.succeed(a.value))),
    );
    // An answer this app does not know: refused, as far as it can tell.
    const exit = yield* Schema.decodeUnknownEffect(Schema.toCodecJson(Rpc.exitSchema(rpc)))(answer).pipe(Effect.mapError(() => refused("refused")));
    return yield* exit;
    // A bug there is not this window's defect.
  }).pipe(Effect.catchDefect(() => Effect.fail(refused("refused")))) as Effect.Effect<unknown, unknown>;

const uploadRpc = (tag: "BeginAttachment" | "AppendAttachmentChunk" | "CommitAttachment"): Rpc.AnyWithProps => AftermathRpcs.requests.get(tag) as unknown as Rpc.AnyWithProps;

interface FileRow {
  readonly name: string;
  readonly mime: string;
  readonly kind: NonNullable<AttachmentRejected["kind"]>;
  readonly size: number;
  readonly fileName: string;
}

/** Uploads files of this machine there, in order: each one's id there, beside its own. */
export const sendFiles = (peer: Pick<PeerHttp, "rpc">, dir: string, ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sent: { id: string; as: string }[] = [];
    for (const id of new Set(ids)) {
      const rows = yield* sql<FileRow>`SELECT name, mime, kind, size, file_name AS "fileName" FROM attachments WHERE id = ${id}`.pipe(Effect.orDie);
      const row = rows[0];
      if (row === undefined) return yield* Effect.fail(new AttachmentRejected({ reason: "unknown", kind: null, attachmentId: id }));
      const size = Number(row.size);
      const cut = () => new AttachmentRejected({ reason: "incomplete", kind: row.kind, attachmentId: id });
      const one = Effect.scoped(
        Effect.gen(function* () {
          const file = yield* Effect.acquireRelease(Effect.tryPromise({ try: () => open(join(dir, row.fileName), "r"), catch: cut }), (f) => Effect.promise(() => f.close().catch(() => undefined)));
          const { attachmentId } = (yield* callThere(peer, uploadRpc("BeginAttachment"), { name: row.name, mime: row.mime, size })) as { attachmentId: string };
          for (let offset = 0; offset < size; ) {
            const chunk = new Uint8Array(Math.min(UPLOAD_CHUNK_BYTES, size - offset));
            const { bytesRead } = yield* Effect.tryPromise({ try: () => file.read(chunk, 0, chunk.byteLength, offset), catch: cut });
            if (bytesRead === 0) return yield* Effect.fail(cut());
            yield* callThere(peer, uploadRpc("AppendAttachmentChunk"), { attachmentId, offset, bytes: chunk.subarray(0, bytesRead) });
            offset += bytesRead;
          }
          yield* callThere(peer, uploadRpc("CommitAttachment"), { attachmentId });
          return attachmentId;
        }),
      ).pipe(
        // The composer marks the file by the id it has here.
        Effect.mapError((e) =>
          e instanceof AttachmentRejected
            ? new AttachmentRejected({ reason: e.reason, kind: e.kind, attachmentId: id, ...(e.maxBytes === undefined ? {} : { maxBytes: e.maxBytes }) })
            : e instanceof ThreadMoveRefused
              ? e
              : refused("refused"),
        ),
      );
      sent.push({ id: yield* one, as: id });
    }
    return sent;
  });

/** What `to` has other than `from`, whole where parts belong together (an agent and its model); null: nothing. */
export const settingsDiff = (from: MoveSettings, to: MoveSettings): MoveSettingsPatch | null => {
  const model = from.agent !== to.agent || from.model !== to.model;
  const patch: MoveSettingsPatch = {
    ...(from.title === to.title ? {} : { title: to.title }),
    ...(from.permissionMode === to.permissionMode ? {} : { permissionMode: to.permissionMode }),
    ...(model ? { agent: to.agent, model: to.model } : {}),
    ...(model || from.effort !== to.effort ? { effort: to.effort ?? null } : {}),
  };
  return Object.keys(patch).length === 0 ? null : patch;
};

/** `now` with `patch` in it. */
export const withSettings = <T extends MoveSettings>(now: T, patch: MoveSettingsPatch): T => {
  const { effort, ...rest } = patch;
  const next = { ...now, ...rest };
  if (effort === undefined) return next;
  const { effort: _was, ...without } = next;
  return (effort === null ? without : { ...without, effort }) as T;
};
