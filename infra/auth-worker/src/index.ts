import { cleanup, handle } from "./app.js";
import { cloudTick } from "./cloud/hosts.js";
import { providerFromEnv } from "./cloud/setup.js";
import type { Env } from "./env.js";

/** AFT-546: the relay room per host Mac (wrangler.jsonc `durable_objects`). */
export { RelayObject } from "./relay.js";

/** The Worker: requests go to `app.ts`; the daily cron runs the cleanup, the 5-minute one the cloud tick. */
export default {
  fetch: (request: Request, env: Env, ctx: { waitUntil(promise: Promise<unknown>): void }): Promise<Response> =>
    handle(request, env, { waitUntil: (promise) => ctx.waitUntil(promise) }),
  scheduled: async (controller: { cron?: string }, env: Env, ctx: { waitUntil(promise: Promise<unknown>): void }): Promise<void> => {
    if (controller.cron === CLOUD_CRON) {
      ctx.waitUntil(cloudTick(env, providerFromEnv(env, (input, init) => fetch(input, init)), Math.floor(Date.now() / 1000)));
      return;
    }
    ctx.waitUntil(cleanup(env));
  },
};

/** wrangler.jsonc `triggers.crons`: idle stop, scheduled wakes and wake timeouts. */
const CLOUD_CRON = "*/5 * * * *";
