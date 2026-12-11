import { cleanup, handle } from "./app.js";
import type { Env } from "./env.js";

/** The Worker: requests go to `app.ts`; the daily cron trigger runs the cleanup. */
export default {
  fetch: (request: Request, env: Env): Promise<Response> => handle(request, env),
  scheduled: async (_controller: unknown, env: Env, ctx: { waitUntil(promise: Promise<unknown>): void }): Promise<void> => {
    ctx.waitUntil(cleanup(env));
  },
};
