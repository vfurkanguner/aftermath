import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { RUNNER_RUN_ID } from "@aftermath/contracts";
import { NodeHttpServerRequest, NodeStream } from "@effect/platform-node";
import { Effect, Option } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { CurrentRemoteCaller } from "../remote/lan-listener.js";
import type { RouteAnswer, RunnerHost } from "./host.js";

/*
 * Runner runs (AFT-630): `/runner-run/*` on the LAN app, where the Mac that owns a card sends it
 * one of the card's runs. The LAN guard has already checked the request's signature and Noise
 * session; only the owner's own devices are answered (anyone else: a bare 404, as for an unknown
 * path). The host is built after the LAN app, so it is looked up per request.
 */

const JSON_BODY_MAX = 4 * 1024 * 1024;
const NO_STORE = { "cache-control": "no-store" } as const;

const answer = (a: RouteAnswer) =>
  Effect.gen(function* () {
    if (a.file !== undefined) {
      const file = a.file;
      const size = yield* Effect.promise(() => stat(file).then((s) => s.size, () => -1));
      if (size < 0) return HttpServerResponse.empty({ status: 404, headers: NO_STORE });
      const body = NodeStream.fromReadable({ evaluate: () => createReadStream(file) });
      return HttpServerResponse.stream(body, { status: 200, contentType: "application/octet-stream", contentLength: size, headers: { ...NO_STORE, "content-length": String(size) } });
    }
    if (a.body === undefined) return HttpServerResponse.empty({ status: a.status, headers: NO_STORE });
    return HttpServerResponse.jsonUnsafe(a.body, { status: a.status, headers: NO_STORE });
  });

const readJson = (incoming: IncomingMessage): Promise<unknown> =>
  new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    incoming.on("data", (c: Buffer) => {
      size += c.length;
      if (size > JSON_BODY_MAX) {
        incoming.destroy();
        resolve(undefined);
      } else chunks.push(c);
    });
    incoming.once("end", () => {
      try {
        resolve(chunks.length === 0 ? undefined : JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        resolve(undefined);
      }
    });
    incoming.once("error", () => resolve(undefined));
  });

export const runnerRunRoutes = (host: () => RunnerHost | undefined) =>
  HttpRouter.use((router) =>
    router.add(
      "*",
      "/runner-run/*",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const caller = yield* Effect.serviceOption(CurrentRemoteCaller);
        const h = host();
        const incoming = NodeHttpServerRequest.toIncomingMessage(request) as IncomingMessage;
        if (Option.isNone(caller) || !caller.value.isOwner || h === undefined) {
          incoming.resume();
          return HttpServerResponse.empty({ status: 404 });
        }
        const url = new URL(request.url, "http://lan");
        const segments = url.pathname.split("/").filter((s) => s !== "");
        // ["runner-run", "begin"] | ["runner-run", <id>, <verb>?]
        const id = segments[1];
        const verb = segments[2];
        const method = request.method;
        if (segments.length === 2 && id === "begin" && method === "POST") return yield* answer(yield* h.begin(yield* Effect.promise(() => readJson(incoming))));
        // ["runner-run", <id>, "tool", <callId>]: the Mac's answer to a relayed board tool call.
        if (id !== undefined && RUNNER_RUN_ID.test(id) && segments.length === 4 && verb === "tool" && method === "POST" && /^c\d{1,9}$/.test(segments[3] ?? "")) {
          return yield* answer(yield* h.toolAnswer(id, segments[3] ?? "", yield* Effect.promise(() => readJson(incoming))));
        }
        if (id === undefined || !RUNNER_RUN_ID.test(id) || segments.length > 3) {
          incoming.resume();
          return HttpServerResponse.empty({ status: 404 });
        }
        if (verb === undefined && method === "GET") {
          const after = Number(url.searchParams.get("after") ?? "0");
          return yield* answer(yield* h.status(id, after));
        }
        if (verb === "bundle" && method === "PUT") return yield* answer(yield* h.putBundle(id, incoming));
        if (verb === "start" && method === "POST") return yield* answer(yield* h.start(id));
        if (verb === "result" && method === "GET") return yield* answer(yield* h.result(id));
        if (verb === "cancel" && method === "POST") return yield* answer(yield* h.cancel(id));
        if (verb === "done" && method === "POST") return yield* answer(yield* h.done(id));
        incoming.resume();
        return HttpServerResponse.empty({ status: 404 });
      }),
    ),
  );
