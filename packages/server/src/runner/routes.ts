import type { IncomingMessage } from "node:http";
import { RUNNER_SUITE_PATH } from "@aftermath/contracts";
import { NodeHttpServerRequest, NodeStream } from "@effect/platform-node";
import { Effect, Option } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { CurrentRemoteCaller } from "../remote/lan-listener.js";
import type { RunnerDeps } from "./suite-host.js";
import { serveRunnerSuite } from "./suite-route.js";

/*
 * AFT-628: `POST /runner/suite` on the LAN app. The LAN guard has checked the request's signature
 * and its Noise session; only the owner's own devices (another of the owner's machines running a
 * board) may send a job: anyone else, or a machine whose runner is not set up yet, gets a bare 404.
 */
export const runnerRoutes = (deps: () => RunnerDeps | undefined) =>
  HttpRouter.use((router) =>
    router.add(
      "POST",
      RUNNER_SUITE_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const caller = yield* Effect.serviceOption(CurrentRemoteCaller);
        const d = deps();
        if (Option.isNone(caller) || !caller.value.isOwner || d === undefined) return HttpServerResponse.empty({ status: 404 });
        const incoming = NodeHttpServerRequest.toIncomingMessage(request) as IncomingMessage;
        const answer = serveRunnerSuite(incoming, d);
        const body = NodeStream.fromReadable({ evaluate: () => answer });
        return HttpServerResponse.stream(body, { status: 200, contentType: "application/x-ndjson", headers: { "cache-control": "no-store" } });
      }),
    ),
  );
