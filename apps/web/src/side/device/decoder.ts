import {
  DEVICE_AVC_KEYFRAME_FLAG,
  DEVICE_IMAGE_PNG,
  DEVICE_MSG_AVC,
  DEVICE_MSG_IMAGE,
  DEVICE_MSG_JSON,
  DEVICE_STREAM_REPLACED_CODE,
  type DeviceScreen,
  type DeviceStreamControl,
} from "@aftermath/contracts";

/*
 * One `/device?cap=` socket and the pictures it carries (contracts `device.ts`): iOS sends an
 * H.264 `config` (its avcC) and access units, decoded by WebCodecs' `VideoDecoder`; Android sends
 * PNG pictures at the panel's size, decoded by `createImageBitmap`. Each decoded picture goes to
 * `onPicture` once, in stream order, and is released right after. Nothing here draws: the view
 * owns the canvas.
 *
 * A decoder never sees a delta it cannot use: after a (re)configure, a `dropped` report or a
 * decode error it waits for a keyframe (the server resumes a dropped H.264 stream with one).
 * Closing is idempotent and safe at any point: a decode still in flight is released, not drawn.
 */

export type EndReason = Extract<DeviceStreamControl, { type: "ended" }>["reason"];

export interface StreamHandlers {
  /** The input surface and the UI orientation the server knows of. */
  onScreen(screen: DeviceScreen, orientation: string): void;
  /** One decoded picture (`width × height` pixels); valid only during the call. */
  onPicture(source: CanvasImageSource, width: number, height: number): void;
  onDropped(count: number): void;
  /** Task 5 (Android): the USB-debugging prompt for another adb is shown (`text`: the copy) or gone. */
  onAdbPrompt?(shown: boolean, text: string): void;
  /** The server ended the stream (`ended` control); called at most once. */
  onEnded(reason: EndReason): void;
  /**
   * The socket is gone without an `ended`: `opened` false when it never opened (a capability the
   * server refused answers 404 before the upgrade), or `replaced` when a newer socket of the same
   * session took over.
   */
  onLost(opened: boolean, replaced: boolean): void;
  /** The H.264 decoder failed: a new socket gets a fresh keyframe. */
  onDecodeError(): void;
}

export interface DeviceStream {
  readonly codec: () => "avc" | "png" | null;
  close(): void;
}

const AVC_HEADER_BYTES = 1 + 1 + 8;
const IMAGE_HEADER_BYTES = 1 + 1 + 2 + 2 + 8;
/** At most this many PNG decodes in flight; a newer picture replaces a waiting one. */
const IMAGE_DECODES_IN_FLIGHT = 2;
const PNG_TYPE = "image/png";

const hex2 = (n: number): string => n.toString(16).padStart(2, "0");

/** `avc1.PPCCLL` from an AVCDecoderConfigurationRecord (profile, compatibility, level). */
export const codecOf = (avcC: Uint8Array): string =>
  `avc1.${hex2(avcC[1] ?? 0)}${hex2(avcC[2] ?? 0)}${hex2(avcC[3] ?? 0)}`;

const base64Bytes = (b64: string): Uint8Array => {
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
};

const isControl = (value: unknown): value is DeviceStreamControl =>
  typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";

export const openDeviceStream = (url: string, handlers: StreamHandlers): DeviceStream => {
  let closed = false;
  let opened = false;
  let ended = false;
  let codec: "avc" | "png" | null = null;

  // ---- H.264
  let decoder: VideoDecoder | null = null;
  let needKey = true;

  const closeDecoder = (): void => {
    const d = decoder;
    decoder = null;
    if (d !== null && d.state !== "closed") {
      try {
        d.close();
      } catch {
        // Already closed by an error: nothing to release.
      }
    }
  };

  const makeDecoder = (cfg: VideoDecoderConfig): void => {
    closeDecoder();
    const d = new VideoDecoder({
      output: (frame) => {
        try {
          if (!closed && decoder === d) handlers.onPicture(frame, frame.displayWidth, frame.displayHeight);
        } finally {
          frame.close();
        }
      },
      error: () => {
        // The decoder closed itself: the view opens a new socket, which starts at a keyframe.
        // Only the current one matters; a closed stream reports nothing.
        if (closed || decoder !== d) return;
        decoder = null;
        needKey = true;
        handlers.onDecodeError();
      },
    });
    d.configure(cfg);
    decoder = d;
    needKey = true;
  };

  const onConfig = (control: Extract<DeviceStreamControl, { type: "config" }>): void => {
    codec = "avc";
    const description = base64Bytes(control.avcC);
    const config: VideoDecoderConfig = {
      codec: codecOf(description),
      description,
      codedWidth: control.width,
      codedHeight: control.height,
      optimizeForLatency: true,
    };
    makeDecoder(config);
  };

  const onUnit = (bytes: Uint8Array<ArrayBuffer>): void => {
    if (bytes.byteLength <= AVC_HEADER_BYTES) return;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const key = (bytes[1]! & DEVICE_AVC_KEYFRAME_FLAG) !== 0;
    const timestamp = Number(view.getBigUint64(2));
    const d = decoder;
    if (d === null || d.state !== "configured") return;
    if (needKey && !key) return;
    needKey = false;
    try {
      d.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp, data: bytes.subarray(AVC_HEADER_BYTES) }));
    } catch {
      needKey = true;
    }
  };

  // ---- PNG
  let imageSeq = 0;
  let drawnSeq = 0;
  let inFlight = 0;
  let waiting: { seq: number; blob: Blob } | null = null;

  const decodeImage = (seq: number, blob: Blob): void => {
    inFlight += 1;
    void createImageBitmap(blob)
      .then(
        (bitmap) => {
          try {
            // A picture older than one already drawn is skipped: pictures stand alone.
            if (!closed && seq > drawnSeq) {
              drawnSeq = seq;
              handlers.onPicture(bitmap, bitmap.width, bitmap.height);
            }
          } finally {
            bitmap.close();
          }
        },
        () => undefined,
      )
      .finally(() => {
        inFlight -= 1;
        const next = waiting;
        waiting = null;
        if (next !== null && !closed) decodeImage(next.seq, next.blob);
      });
  };

  const onImage = (bytes: Uint8Array<ArrayBuffer>): void => {
    if (bytes.byteLength <= IMAGE_HEADER_BYTES || bytes[1] !== DEVICE_IMAGE_PNG) return;
    codec = "png";
    imageSeq += 1;
    const blob = new Blob([bytes.subarray(IMAGE_HEADER_BYTES)], { type: PNG_TYPE });
    if (inFlight >= IMAGE_DECODES_IN_FLIGHT) waiting = { seq: imageSeq, blob };
    else decodeImage(imageSeq, blob);
  };

  // ---- the socket
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  ws.onopen = () => {
    opened = true;
  };
  ws.onmessage = (event: MessageEvent) => {
    if (closed || !(event.data instanceof ArrayBuffer)) return;
    const bytes = new Uint8Array(event.data);
    switch (bytes[0]) {
      case DEVICE_MSG_JSON: {
        let control: unknown;
        try {
          control = JSON.parse(new TextDecoder().decode(bytes.subarray(1)));
        } catch {
          return;
        }
        if (!isControl(control)) return;
        switch (control.type) {
          case "config":
            onConfig(control);
            return;
          case "screen":
            handlers.onScreen(control.screen, control.orientation);
            return;
          case "dropped":
            // H.264 resumes at the server's next keyframe; never feed a delta before it.
            needKey = true;
            handlers.onDropped(control.count);
            return;
          case "adb-prompt":
            handlers.onAdbPrompt?.(control.shown, control.text);
            return;
          case "ended":
            if (ended) return;
            ended = true;
            handlers.onEnded(control.reason);
            return;
        }
        return;
      }
      case DEVICE_MSG_AVC:
        onUnit(bytes);
        return;
      case DEVICE_MSG_IMAGE:
        onImage(bytes);
        return;
    }
  };
  ws.onclose = (event: CloseEvent) => {
    closeDecoder();
    if (closed || ended) return;
    closed = true;
    handlers.onLost(opened, event.code === DEVICE_STREAM_REPLACED_CODE);
  };
  // A failed socket always closes as well: the close reports it.
  ws.onerror = () => undefined;

  return {
    codec: () => codec,
    close: () => {
      if (closed) return;
      closed = true;
      waiting = null;
      closeDecoder();
      ws.onmessage = null;
      ws.onclose = null;
      if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) ws.close();
    },
  };
};
