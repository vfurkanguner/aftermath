import { MoveArtifact, MoveArtifactMark, MoveArtifactShare } from "@aftermath/contracts";
import { Effect, Option, Schema } from "effect";
import type { ArtifactsShape } from "../artifacts/service.js";
import type { PeerHttp } from "./client.js";

/*
 * A thread's artifacts on both its machines: the same id and version numbers here and there, so what
 * its agent links to opens on this one, also while the other sleeps. `base` is what both had after
 * the last look: whichever side changed since gives its versions to the other. Changed on both: the
 * other machine's versions keep their numbers (its agent named them), and this one's go on top.
 */

export type ArtifactCopies = Pick<ArtifactsShape, "marks" | "copyOf" | "receive" | "setShare">;
/** An artifact made there long ago comes with this many of its versions. */
const VERSIONS_MAX = 20;

const ArtifactPost = Schema.Union([Schema.Struct({ copy: MoveArtifact }), Schema.Struct({ id: Schema.String, share: Schema.NullOr(MoveArtifactShare) })]);
const CopyWire = Schema.toCodecJson(MoveArtifact);
const PostWire = Schema.toCodecJson(ArtifactPost);
export const encodeCopy = Schema.encodeEffect(CopyWire);
/** What `POST /thread-move/in/<id>/artifact` takes. */
export const decodePost = Schema.decodeUnknownOption(PostWire);
const decodeMarks = Schema.decodeUnknownOption(Schema.Array(MoveArtifactMark));
export const marksOf = (raw: unknown): ReadonlyArray<MoveArtifactMark> | null => Option.getOrNull(decodeMarks(raw));

type Mark = MoveArtifactMark | undefined;
const same = (a: Mark, b: Mark): boolean => a?.version === b?.version && a?.updatedMs === b?.updatedMs;
const newer = (a: MoveArtifactMark, b: Mark): boolean => b === undefined || a.version > b.version || (a.version === b.version && a.updatedMs > b.updatedMs);
const shareKey = (m: Mark): string => (m?.share == null ? "" : JSON.stringify([m.share.shareId, m.share.version, m.share.updatedMs, m.share.notes]));

export interface SyncInput {
  readonly artifacts: ArtifactCopies;
  readonly peer: Pick<PeerHttp, "json">;
  readonly moveId: string;
  readonly threadId: string;
  readonly projectId: string;
  readonly base: ReadonlyArray<MoveArtifactMark>;
  readonly theirs: ReadonlyArray<MoveArtifactMark>;
}

/** Brings both sides level; what they have in common afterwards (one that failed keeps its old mark, and is tried again). */
export const syncArtifacts = ({ artifacts, peer, moveId, threadId, projectId, base, theirs }: SyncInput): Effect.Effect<ReadonlyArray<MoveArtifactMark>> =>
  Effect.gen(function* () {
    const path = `/thread-move/in/${moveId}/artifact`;
    const place = { projectId, threadId };
    const post = (body: typeof ArtifactPost.Type) =>
      Schema.encodeEffect(PostWire)(body).pipe(
        Effect.flatMap((wire) => Effect.tryPromise(() => peer.json("POST", path, wire))),
        Effect.flatMap((r) => (r.status === 204 ? Effect.void : Effect.fail(new Error(`artifact: ${r.status}`)))),
      );
    /** That version there; null: it has none. */
    const versionThere = (id: string, version: number) =>
      Effect.tryPromise(() => peer.json("GET", `${path}?${new URLSearchParams({ artifact: id, version: String(version) })}`)).pipe(
        Effect.flatMap((r): Effect.Effect<MoveArtifact | null, unknown> =>
          r.status === 200 ? Schema.decodeUnknownEffect(CopyWire)(r.body) : r.status === 404 ? Effect.succeed(null) : Effect.fail(new Error(`artifact: ${r.status}`)),
        ),
      );
    const isIt = (copy: MoveArtifact, id: string, v: number) => copy.artifact.id === id && copy.version.version === v;
    const pull = (id: string, from: number, to: number) =>
      Effect.gen(function* () {
        for (let v = Math.max(1, from, to - VERSIONS_MAX + 1); v <= to; v++) {
          const copy = yield* versionThere(id, v);
          if (copy !== null && isIt(copy, id, v)) yield* artifacts.receive(copy, place, true);
          else if (v === to) return yield* Effect.fail(new Error("artifact: gone"));
        }
      });
    const push = (id: string, from: number, to: number) =>
      Effect.gen(function* () {
        for (let v = Math.max(1, from, to - VERSIONS_MAX + 1); v <= to; v++) {
          const copy = yield* artifacts.copyOf(id, v);
          if (copy !== null) yield* post({ copy });
        }
      });

    const ours = new Map((yield* artifacts.marks(threadId)).map((m) => [m.id, m]));
    const there = new Map(theirs.map((m) => [m.id, m]));
    const was = new Map(base.map((m) => [m.id, m]));
    const level = new Map<string, MoveArtifactMark>();
    for (const id of new Set([...ours.keys(), ...there.keys()])) {
      const b = was.get(id);
      const mine = ours.get(id);
      const their = there.get(id);
      const one = Effect.gen(function* () {
        const mineNew = mine !== undefined && !same(mine, b);
        const theirNew = their !== undefined && !same(their, b);
        if (theirNew && mineNew && b !== undefined && !same(mine, their)) {
          const from = Math.max(1, Math.min(b.version, their.version), their.version - VERSIONS_MAX + 1);
          const named = new Map<number, MoveArtifact>();
          for (let v = from; v <= their.version; v++) {
            const copy = yield* versionThere(id, v);
            if (copy !== null && isIt(copy, id, v)) named.set(v, copy);
            else if (v === their.version) return yield* Effect.fail(new Error("artifact: gone"));
          }
          // Made here since; a version drawn into since counts as made. One that is theirs already (put here
          // before a push that failed) is not made again.
          const kept: MoveArtifact[] = [];
          for (let v = mine.version === b.version ? b.version : b.version + 1; v <= mine.version; v++) {
            const copy = yield* artifacts.copyOf(id, v);
            if (copy !== null && (v === b.version || named.get(v)?.version.createdMs !== copy.version.createdMs)) kept.push(copy);
          }
          const top = their.version + kept.length;
          // The newest first and all of it, so nothing is lost if it ends half way.
          yield* Effect.gen(function* () {
            for (const [i, copy] of [...kept.entries()].reverse()) {
              const updatedMs = Math.max(copy.artifact.updatedMs, their.updatedMs + 1);
              yield* artifacts.receive({ ...copy, artifact: { ...copy.artifact, version: top, updatedMs }, version: { ...copy.version, version: their.version + 1 + i } }, place, true);
            }
            for (const copy of named.values()) yield* artifacts.receive(kept.length === 0 ? copy : { ...copy, artifact: { ...copy.artifact, version: top } }, place, true);
          }).pipe(Effect.uninterruptible);
          yield* push(id, their.version + 1, their.version + kept.length);
        } else if (theirNew && newer(their, mine)) yield* pull(id, mine === undefined ? 1 : Math.min(mine.version + 1, their.version), their.version);
        else if (mineNew && newer(mine, their)) yield* push(id, their === undefined ? 1 : Math.min(their.version + 1, mine.version), mine.version);
        // The link: whichever side made, renewed or ended it. Both did: the one its agent named.
        if (their !== undefined && shareKey(their) !== shareKey(b)) {
          // Never another thread's, whatever id it names.
          if ((yield* artifacts.marks(threadId)).some((m) => m.id === id)) yield* artifacts.setShare(id, their.share);
        }
        else if (mine !== undefined && shareKey(mine) !== shareKey(b)) yield* post({ id, share: mine.share });
        // Deleted here: noted as it is there, so it stays away until it changes there.
        const agreed = (yield* artifacts.marks(threadId)).find((m) => m.id === id) ?? their;
        if (agreed !== undefined) level.set(id, agreed);
      });
      yield* one.pipe(Effect.catchCause(() => Effect.sync(() => void (b === undefined ? undefined : level.set(id, b)))));
    }
    return [...level.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  }).pipe(Effect.catchCause(() => Effect.succeed(base)));
