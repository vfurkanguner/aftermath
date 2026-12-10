import { handle } from "./relay.js";

/** The Worker: every request goes to the relay's two routes (`relay.ts`). */
export default {
  fetch: (request: Request): Promise<Response> => handle(request),
};
