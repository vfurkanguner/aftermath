import { Schema } from "effect";

/*
 * Errors shared by more than one RPC group. They live apart from `rpc.ts` so
 * `media.ts` can use them without an import cycle (`rpc.ts` imports `media.ts`).
 * `rpc.ts` re-exports both, so consumers keep importing them from the barrel.
 */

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
