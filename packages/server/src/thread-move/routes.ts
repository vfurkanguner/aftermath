import { createReadStream } from "node:fs";
import type { IncomingMessage } from "node:http";
import { Duplex } from "node:stream";
import { AGENT_SIGN_IN_PATH, HOST_GITHUB_PATH, isMovePartName, MOVE_ID, THREAD_MOVE_IN_PATH, THREAD_MOVE_OUT_PATH, THREAD_MOVE_PROJECT_PATH, THREAD_MOVE_READY_PATH, THREAD_PORT_PATH, THREAD_PORT_PROTOCOL } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import type { Socket } from "effect/socket";
import { NodeHttpServerRequest, NodeStream } from "@effect/platform-node";
import { CurrentRemoteCaller } from "../remote/lan-listener.js";
import type { MoveRouteAnswer, MoveRoutes } from "./service.js";

/*
 * Thread move routes on the LAN app (spec §Transport). The LAN guard has already checked the
 * request's signature and its Noise session; these take the caller it provides, and the service
 * answers only the owner's devices. Every other shape (an id that is not a UUID, a part name off the
 * pattern, an unknown path) is a bare 404. The service is built after the LAN app, so it is looked
 * up per request (`routes()`; undefined until then: 404).
 */

const JSON_BODY_MAX = 64 * 1024 * 1024;
const NO_STORE = { "cache-control": "no-store" } as const;

const answer = (a: MoveRouteAnswer) => {
  if (a.file !== undefined) {
    const { path, offset, length } = a.file;
    if (length === 0) return HttpServerResponse.empty({ status: 200, headers: { ...NO_STORE, "content-length": "0" } });
    const body = NodeStream.fromReadable({ evaluate: () => createReadStream(path, { start: offset, end: offset + length - 1 }) });
    return HttpServerResponse.stream(body, { status: 200, contentType: "application/octet-stream", contentLength: length, headers: { ...NO_STORE, "content-length": String(length) } });
  }
  if (a.body === undefined) return HttpServerResponse.empty({ status: a.status, headers: NO_STORE });
  return HttpServerResponse.jsonUnsafe(a.body, { status: a.status, headers: NO_STORE });
};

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

/** An upgraded connection as a Node stream. */
const duplexOf = (reader: Socket.Reader, writer: Socket.Writer): Duplex => {
  let reading = false;
  const duplex: Duplex = new Duplex({
    read: () => {
      if (reading) return;
      reading = true;
      Effect.runPromise(reader.pull).then(
        (chunks) => {
          reading = false;
          // The last `push` may ask for more at once.
          duplex.push(Buffer.concat(chunks.map((c) => Buffer.from(c as Uint8Array))));
        },
        () => duplex.destroy(),
      );
    },
    write: (chunk: Buffer, _encoding, done) => void Effect.runPromise(writer.write(chunk)).then(() => done(), (e: unknown) => done(e as Error)),
  });
  duplex.on("error", () => undefined);
  return duplex;
};

const offsetOf = (url: URL): number | null => {
  const raw = url.searchParams.get("offset");
  if (raw === null || !/^\d{1,15}$/.test(raw)) return null;
  return Number(raw);
};

const afterOf = (url: URL): number | undefined => {
  const raw = url.searchParams.get("after");
  return raw !== null && /^\d{1,15}$/.test(raw) ? Number(raw) : undefined;
};

export const threadMoveRoutes = (routes: () => MoveRoutes | undefined) =>
  HttpRouter.use((router) =>
    router.add(
      "*",
      "/thread-move/*",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const caller = yield* Effect.serviceOption(CurrentRemoteCaller);
        const r = routes();
        if (Option.isNone(caller) || r === undefined) return HttpServerResponse.empty({ status: 404 });
        const incoming = NodeHttpServerRequest.toIncomingMessage(request) as IncomingMessage;
        const url = new URL(request.url, "http://lan");
        const path = url.pathname;
        const method = request.method;
        if (path === THREAD_PORT_PATH) {
          const serve = method === "GET" && request.headers["upgrade"] === THREAD_PORT_PROTOCOL ? r.port(caller.value) : null;
          if (serve === null) return HttpServerResponse.empty({ status: 404 });
          const socket = yield* Effect.orDie(request.upgrade);
          const reader = yield* socket.reader.pipe(Effect.orDie);
          const writer = yield* socket.writer;
          const raw = duplexOf(reader, writer);
          yield* Effect.addFinalizer(() => Effect.sync(() => raw.destroy()));
          serve(raw);
          yield* Effect.callback<void>((resume) => void raw.once("close", () => resume(Effect.void)));
          return HttpServerResponse.empty();
        }
        const body = () => Effect.promise(() => readJson(incoming));
        if (path === THREAD_MOVE_READY_PATH && method === "GET") return answer(yield* r.ready(caller.value, (url.searchParams.get("agent") ?? "").slice(0, 40), url.searchParams.get("account")));
        if (path === THREAD_MOVE_PROJECT_PATH && method === "POST") return answer(yield* r.project(caller.value, yield* body()));
        // AFT-645: the agent's sign-in here: POST start, GET /<id>, POST /<id>/code.
        if (path === AGENT_SIGN_IN_PATH && method === "POST") return answer(yield* r.signInStart(caller.value, yield* body()));
        if (path === HOST_GITHUB_PATH && (method === "GET" || method === "POST" || method === "DELETE")) return answer(yield* r.github(caller.value, method, method === "POST" ? yield* body() : undefined));
        if (path.startsWith(`${AGENT_SIGN_IN_PATH}/`)) {
          const [id, verb, ...more] = path.slice(AGENT_SIGN_IN_PATH.length + 1).split("/");
          if (id === undefined || !MOVE_ID.test(id) || more.length > 0) return HttpServerResponse.empty({ status: 404 });
          if (verb === undefined && method === "GET") return answer(yield* r.signInGet(caller.value, id));
          if (verb === "code" && method === "POST") return answer(yield* r.signInCode(caller.value, id, yield* body()));
          return HttpServerResponse.empty({ status: 404 });
        }
        const segments = path.split("/").filter((s) => s !== "");
        // ["thread-move", "out"|"in", <id>?, <part|verb>?]
        const side = segments[1];
        const id = segments[2];
        const rest = segments[3];
        if (segments.length > 4 || (id !== undefined && !MOVE_ID.test(id))) return HttpServerResponse.empty({ status: 404 });
        if (`/${segments.slice(0, 2).join("/")}` === THREAD_MOVE_OUT_PATH && side === "out") {
          if (id === undefined && method === "POST") return answer(yield* r.outBegin(caller.value, yield* body()));
          if (id !== undefined && rest === undefined && method === "GET") return caller.value.isOwner ? answer(yield* r.outStatus(id)) : HttpServerResponse.empty({ status: 404 });
          if (id !== undefined && rest === "commit" && method === "POST") return answer(yield* r.outCommit(caller.value, id, yield* body()));
          if (id !== undefined && rest === "abort" && method === "POST") return answer(yield* r.outAbort(caller.value, id));
          if (id !== undefined && rest === "resumed" && method === "POST") return caller.value.isOwner ? answer(yield* r.outResumed(id)) : HttpServerResponse.empty({ status: 404 });
          if (id !== undefined && rest !== undefined && isMovePartName(rest) && method === "GET") {
            const offset = offsetOf(url);
            if (offset === null || !caller.value.isOwner) return HttpServerResponse.empty({ status: 404 });
            return answer(yield* r.outPart(id, rest, offset));
          }
        }
        if (`/${segments.slice(0, 2).join("/")}` === THREAD_MOVE_IN_PATH && side === "in") {
          if (id === undefined && method === "POST") return answer(yield* r.inBegin(caller.value, yield* body()));
          if (id !== undefined && rest === undefined && method === "GET") return caller.value.isOwner ? answer(yield* r.inStatus(id, afterOf(url))) : HttpServerResponse.empty({ status: 404 });
          if (id !== undefined && rest === "import" && method === "POST") return caller.value.isOwner ? answer(yield* r.inImport(id)) : HttpServerResponse.empty({ status: 404 });
          if (id !== undefined && rest === "message" && method === "POST") return answer(yield* r.inMessage(caller.value, id, yield* body()));
          if (id !== undefined && rest === "artifact" && method === "GET") return answer(yield* r.inArtifact(caller.value, id, (url.searchParams.get("artifact") ?? "").slice(0, 64), Number(url.searchParams.get("version"))));
          if (id !== undefined && rest === "artifact" && method === "POST") return answer(yield* r.inArtifactPut(caller.value, id, yield* body()));
          if (id !== undefined && rest === "commit" && method === "POST") return answer(yield* r.inCommit(caller.value, id));
          if (id !== undefined && rest === "abort" && method === "POST") return answer(yield* r.inAbort(caller.value, id));
          if (id !== undefined && rest !== undefined && isMovePartName(rest) && method === "PUT") {
            const offset = offsetOf(url);
            if (offset === null || !caller.value.isOwner) {
              incoming.resume();
              return HttpServerResponse.empty({ status: 404 });
            }
            return answer(yield* r.inPut(id, rest, offset, incoming));
          }
        }
        return HttpServerResponse.empty({ status: 404 });
      }),
    ),
  );
