import { AUTH_CEREMONY_PREFIX, BETTER_AUTH_BASE_PATH } from "@aftermath/contracts";
import { Effect } from "effect";
import { HttpEffect, HttpRouter } from "effect/http";
import { AuthService } from "./auth-service.js";

/*
 * The sign-in routes on the loopback listener: Better Auth under `/api/auth/*` and the ceremony
 * pages under `/auth/*`. They pass the token guard by `isAuthPath` (they rely on the attempt and on
 * Better Auth's origin/CSRF checks), and only for a path made of plain segments: no dot, no escape,
 * no empty segment, so no spelling of a path can reach another route through them.
 */

/** `/api/auth/<seg>/…` or `/auth/<seg>/…`, each segment `[A-Za-z0-9_-]+`, nothing else. */
const AUTH_PATH = /^\/(?:api\/auth|auth)(?:\/[A-Za-z0-9_-]+)+$/;

/** The raw request path (before any normalisation) is one of the sign-in routes'. */
export const isAuthPath = (rawPath: string): boolean => AUTH_PATH.test(rawPath);

export const authRoute = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const auth = yield* AuthService;
    yield* router.add("*", `${BETTER_AUTH_BASE_PATH}/*`, HttpEffect.fromWebHandler(auth.handleApi));
    yield* router.add("*", `${AUTH_CEREMONY_PREFIX}*`, HttpEffect.fromWebHandler(auth.handleCeremony));
  }),
);
