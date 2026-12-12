import { Effect } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";

/**
 * The health route (Cloud 1): answers without the token, so a container's health check and a
 * host's supervisor can ask it. It says only whether the server finished starting: no version,
 * no counts, no paths. `ready` until then is `starting` (503).
 */
export const HEALTH_PATH = "/healthz";

const HTTP_OK = 200;
const HTTP_UNAVAILABLE = 503;
const NO_STORE = { "cache-control": "no-store" } as const;

export interface HealthState {
  readonly ready: () => boolean;
  readonly markReady: () => void;
}

export const makeHealthState = (): HealthState => {
  let ready = false;
  return {
    ready: () => ready,
    markReady: () => {
      ready = true;
    },
  };
};

export const healthAnswer = (ready: boolean): { readonly status: number; readonly body: { readonly status: "ready" | "starting" } } =>
  ready ? { status: HTTP_OK, body: { status: "ready" } } : { status: HTTP_UNAVAILABLE, body: { status: "starting" } };

export const healthRoute = (state: HealthState) =>
  HttpRouter.use((router) =>
    router.add(
      "GET",
      HEALTH_PATH,
      Effect.sync(() => {
        const answer = healthAnswer(state.ready());
        return HttpServerResponse.jsonUnsafe(answer.body, { status: answer.status, headers: NO_STORE });
      }),
    ),
  );
