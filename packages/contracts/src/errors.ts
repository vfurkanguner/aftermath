import { Schema } from "effect";

/*
 * Errors shared by more than one RPC group. They live apart from `rpc.ts` so
 * `media.ts` can use them without an import cycle (`rpc.ts` imports `media.ts`).
 * `rpc.ts` re-exports both, so consumers keep importing them from the barrel.
 */

export class NotGitRepo extends Schema.TaggedError<NotGitRepo>()("NotGitRepo", {
  path: Schema.String,
}) {}

export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", {
  what: Schema.String,
  id: Schema.String,
}) {}
export class DbError extends Schema.TaggedError<DbError>()("DbError", {
  message: Schema.String,
}) {}
/**
 * A filesystem failure while storing, reading or removing media (e.g. ENOSPC, EACCES).
 * `message` is fixed text: never a path, a file name or bytes.
 */
export class StorageError extends Schema.TaggedError<StorageError>()("StorageError", {
  message: Schema.String,
}) {}
/**
 * Remote access (Task 9): a stream a paired device held in `projectId` ended because the host owner
 * ungranted that project (or `"app"`: the account or the device was revoked). Client copy:
 * `ACCESS_COPY.removed`.
 */
export class AccessRemoved extends Schema.TaggedError<AccessRemoved>()("AccessRemoved", {
  projectId: Schema.String,
}) {}
/**
 * Task 5b fix round 3 (owner ruling 2026-12-01): a remote non-owner cannot turn a thread's sandbox
 * off or put a thread (round 4: or a card, `UpdateCard`) in a mode that skips asking. Here, not in
 * `rpc.ts`, so `board.ts` can name it without an import cycle; `rpc.ts` re-exports it.
 */
export class OwnerOnlySetting extends Schema.TaggedError<OwnerOnlySetting>()("OwnerOnlySetting", {
  threadId: Schema.optionalKey(Schema.String),
  cardId: Schema.optionalKey(Schema.String),
  /** Round 5: `SetTestSettings` (what a suite runs) and `OpenTerminal` name the project. */
  projectId: Schema.optionalKey(Schema.String),
  /** Round 5: `WriteTerminal` (typing into a shell). */
  terminalId: Schema.optionalKey(Schema.String),
}) {}
