import { DbError } from "@aftermath/contracts";
import { Effect, Stream } from "effect";

/*
 * Phase 9 Task 0: RPCs that exist in the contract before their service is built fail with this
 * fixed `DbError`, never a silent success. Deleted once every stub is replaced.
 */

export const NOT_WIRED_MESSAGE = "not wired";

export const notWired = (): Effect.Effect<never, DbError> =>
  Effect.fail(new DbError({ message: NOT_WIRED_MESSAGE }));

export const notWiredStream = (): Stream.Stream<never, DbError> =>
  Stream.fail(new DbError({ message: NOT_WIRED_MESSAGE }));
