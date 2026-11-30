import { DEVICE_CAP_PARAM, DEVICE_PATH, DEVICE_WIDTH_PARAM, type DeviceStreamControl } from "@aftermath/contracts";
import { type Cause, Effect, Queue } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { Socket } from "effect/socket";
import { DeviceService, type DeviceManager } from "./device-service.js";

/*
 * `GET DEVICE_PATH?cap=…` (WebSocket): a device session's live stream. Token-free like `/files`:
 * the capability is the authority (256 random bits, granted by `OpenDevice`/`TakeOverDevice`,
 * revoked when the session ends or moves). A missing, unknown or revoked capability, or a request
 * that is not a WebSocket upgrade, gets a bare 404 before any upgrade.
 *
 * Messages are queued per socket and written in order by one fiber; the device service drops
 * frames when the queue's unsent bytes grow (a slow or hidden renderer never builds a backlog).
 * The client sends nothing; whatever it sends is read and discarded until it closes.
 */

const HTTP_NOT_FOUND = 404;
const HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;

type Item = Uint8Array | Socket.CloseEvent;

const jsonBytes = (control: DeviceStreamControl): Uint8Array => {
  const body = Buffer.from(JSON.stringify(control), "utf8");
  const out = Buffer.allocUnsafe(1 + body.length);
  out[0] = 1;
  body.copy(out, 1);
  return out;
};

const handler = (devices: DeviceManager) => (request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    const url = new URL(request.url, "http://localhost");
    const cap = url.searchParams.get(DEVICE_CAP_PARAM);
    const isUpgrade = (request.headers["upgrade"] ?? "").toLowerCase() === "websocket";
    if (cap === null || cap === "" || !isUpgrade || devices.lookup(cap) === null) {
      return HttpServerResponse.empty({ status: HTTP_NOT_FOUND, headers: HEADERS });
    }
    const width = Number(url.searchParams.get(DEVICE_WIDTH_PARAM));
    const socket = yield* Effect.orDie(request.upgrade);
    const writer = yield* socket.writer;
    const queue = yield* Queue.unbounded<Item, Cause.Done>();
    let queued = 0;
    let ended = false;
    const detach = devices.attach(cap, {
      width: Number.isFinite(width) && width > 0 ? width : null,
      push: (message) => {
        if (ended) return queued;
        queued += message.byteLength;
        Queue.offerUnsafe(queue, message);
        return queued;
      },
      backlog: () => queued,
      end: (control, code) => {
        if (ended) return;
        ended = true;
        if (control !== null) Queue.offerUnsafe(queue, jsonBytes(control));
        Queue.offerUnsafe(queue, new Socket.CloseEvent(code, control?.type === "ended" ? control.reason : "replaced"));
        Queue.endUnsafe(queue);
      },
    });
    if (detach === null) {
      yield* writer.write(new Socket.CloseEvent(4000, "ended")).pipe(Effect.ignore);
      return HttpServerResponse.empty();
    }
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        ended = true;
        detach();
        Queue.endUnsafe(queue);
      }),
    );
    // The one writer: in order, each message once; ends after a close event or with the socket.
    yield* Effect.gen(function* () {
      for (;;) {
        const items = yield* Queue.takeAll(queue);
        for (const item of items) {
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
    yield* router.add("GET", DEVICE_PATH, handler(devices));
  }),
);
