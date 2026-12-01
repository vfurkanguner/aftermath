import { DEVICE_CAP_PARAM, DEVICE_PATH, DEVICE_STREAM_ENDED_CODE, DEVICE_WIDTH_PARAM } from "@aftermath/contracts";
import { NodeHttpServerRequest } from "@effect/platform-node";
import { type Cause, Effect, Queue } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { Socket } from "effect/socket";
import { CapAccess, type CapAccessShape } from "../remote/cap-access.js";
import { DeviceService, jsonMessage, type DeviceManager } from "./device-service.js";

/*
 * `GET DEVICE_PATH?cap=…` (WebSocket): a device session's live stream. Token-free like `/files`:
 * the capability is the authority (256 random bits, granted by `OpenDevice`/`TakeOverDevice`,
 * revoked when the session ends or moves). A missing, unknown or revoked capability, or a request
 * that is not a WebSocket upgrade, gets a bare 404 before any upgrade.
 *
 * Messages are queued per socket and written in order by one fiber. A socket write does not wait
 * for the peer (`ws.send` buffers), so the backlog the device service judges is the queue plus
 * the connection's own unsent bytes (`writableLength` of the upgraded TCP socket, which is what
 * `ws` writes to): a renderer that stops reading makes it grow, and frames are then skipped.
 * The client sends nothing; whatever it sends is read and discarded until it closes.
 *
 * Remote access (Task 12): the capability is checked with the caller's grants too: the session's
 * chat's project must be one the caller may use now (`CapAccess`), else the same bare 404. A served
 * socket of a remote caller is held in the access registry under that project: an ungrant or a
 * revocation ends it at once, and no frame batch is written after that (`removed`).
 */

const HTTP_NOT_FOUND = 404;
const HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;
const REPLACED_REASON = "replaced";
const ACCESS_REMOVED_REASON = "access-removed";

type Item = Uint8Array | Socket.CloseEvent;

/** The upgraded connection's unsent bytes, or 0 when the request is not a Node one. */
const unsentOf = (request: HttpServerRequest.HttpServerRequest): (() => number) => {
  try {
    const incoming = NodeHttpServerRequest.toIncomingMessage(request) as { socket?: { writableLength?: number } | null };
    return () => incoming.socket?.writableLength ?? 0;
  } catch {
    return () => 0;
  }
};

const handler = (devices: DeviceManager, access: CapAccessShape) => (request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    const url = new URL(request.url, "http://localhost");
    const cap = url.searchParams.get(DEVICE_CAP_PARAM);
    const isUpgrade = (request.headers["upgrade"] ?? "").toLowerCase() === "websocket";
    const refused = () => HttpServerResponse.empty({ status: HTTP_NOT_FOUND, headers: HEADERS });
    const chatKey = cap === null || cap === "" ? undefined : devices.chatOfCap(cap);
    if (cap === null || chatKey === undefined || !isUpgrade) return refused();
    // The session's chat's project, checked against the caller's grants (Task 12).
    const capProject = yield* access.chatCap(chatKey);
    if (!(yield* access.allows(capProject))) return refused();
    yield* access.afterCheck;
    const width = Number(url.searchParams.get(DEVICE_WIDTH_PARAM));
    const unsent = unsentOf(request);
    const socket = yield* Effect.orDie(request.upgrade);
    const writer = yield* socket.writer;
    const queue = yield* Queue.unbounded<Item, Cause.Done>();
    let queued = 0;
    let ended = false;
    /** An ungrant or revocation reached this socket: no further batch is written. */
    let removed = false;
    const detach = devices.attach(cap, {
      width: Number.isFinite(width) && width > 0 ? width : null,
      push: (message) => {
        if (ended) return;
        queued += message.byteLength;
        Queue.offerUnsafe(queue, message);
      },
      backlog: () => queued + unsent(),
      end: (control, code) => {
        if (ended) return;
        ended = true;
        if (control !== null) Queue.offerUnsafe(queue, jsonMessage(control));
        Queue.offerUnsafe(queue, new Socket.CloseEvent(code, control?.type === "ended" ? control.reason : REPLACED_REASON));
        Queue.endUnsafe(queue);
      },
    });
    if (detach === null) {
      yield* writer.write(new Socket.CloseEvent(DEVICE_STREAM_ENDED_CODE, "ended")).pipe(Effect.ignore);
      return HttpServerResponse.empty();
    }
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        ended = true;
        detach();
        Queue.endUnsafe(queue);
      }),
    );
    // Held under the session's project while it streams: an ungrant ends it now (Task 12).
    const release = yield* access.hold(capProject, () => {
      removed = true;
      if (ended) return;
      ended = true;
      detach();
      Queue.offerUnsafe(queue, jsonMessage({ type: "ended", reason: "closed" }));
      Queue.offerUnsafe(queue, new Socket.CloseEvent(DEVICE_STREAM_ENDED_CODE, ACCESS_REMOVED_REASON));
      Queue.endUnsafe(queue);
    });
    yield* Effect.addFinalizer(() => Effect.sync(release));
    // The one writer: in order, each message once; ends after a close event or with the socket.
    yield* Effect.gen(function* () {
      for (;;) {
        const items = yield* Queue.takeAll(queue);
        // Each batch: past an ungrant only the final `ended` and the close go out.
        for (const item of removed ? items.slice(-2) : items) {
          if (!Socket.isCloseEvent(item)) queued -= item.byteLength;
          yield* writer.write(item);
          if (Socket.isCloseEvent(item)) return;
        }
      }
    }).pipe(Effect.ignore, Effect.forkScoped);
    // Reads until the client (or our close event) ends the socket.
    yield* Effect.gen(function* () {
      const { pull } = yield* socket.reader;
      for (;;) yield* pull;
    }).pipe(Effect.ignore);
    return HttpServerResponse.empty();
  });

export const deviceStreamRoute = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const devices = yield* DeviceService;
    const access = yield* CapAccess;
    yield* router.add("GET", DEVICE_PATH, handler(devices, access));
  }),
);
