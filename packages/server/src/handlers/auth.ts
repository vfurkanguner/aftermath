import { AuthRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { AuthService } from "../auth/auth-service.js";
import { dbBoundary, dbBoundaryStream } from "./chat.js";

/**
 * The sign-in RPCs (remote-access Task 2). `AuthState` carries who is signed in and how, never a
 * token; `AuthStart`'s URL (it names the attempt) goes only to this renderer. Payloads are never
 * logged.
 */
export const authHandlersLayer = AuthRpcs.toLayer(
  Effect.gen(function* () {
    const auth = yield* AuthService;
    return {
      AuthStart: ({ method, purpose, email }) => auth.start(method, purpose ?? "sign-in", email).pipe(dbBoundary("AuthStart")),
      AuthCancel: () => auth.cancel.pipe(dbBoundary("AuthCancel")),
      AuthState: () => auth.state.pipe(dbBoundaryStream("AuthState")),
      AuthAttempt: () => auth.attempt.pipe(dbBoundaryStream("AuthAttempt")),
      GetSignInOptions: () => auth.options.pipe(dbBoundary("GetSignInOptions")),
      SignOut: () => auth.signOut.pipe(dbBoundary("SignOut")),
      ListPasskeys: () => auth.listPasskeys.pipe(dbBoundary("ListPasskeys")),
      DeletePasskey: ({ id }) => auth.deletePasskey(id).pipe(dbBoundary("DeletePasskey")),
      SetAllowSignUp: ({ allow }) => auth.setAllowSignUp(allow).pipe(dbBoundary("SetAllowSignUp")),
      SendTestEmail: ({ to }) => auth.sendTestEmail(to).pipe(dbBoundary("SendTestEmail")),
    };
  }),
);
