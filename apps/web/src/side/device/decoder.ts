import {
  DEVICE_AVC_KEYFRAME_FLAG,
  DEVICE_IMAGE_RGB888_DEFLATE,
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
 * deflated raw RGB888 pictures at the panel's size, inflated by `DecompressionStream` (one at a
 * time; a newer picture replaces one waiting, so the newest is always next), unpacked into one
 * reused `ImageData` and put on a scratch canvas. Each picture goes to `onPicture` once, in stream
 * order. The view owns the visible canvas.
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
  readonly codec: () => "avc" | "rgb" | null;
  close(): void;
}

const AVC_HEADER_BYTES = 1 + 1 + 8;
const IMAGE_HEADER_BYTES = 1 + 1 + 2 + 2 + 8;
const RGB888_BYTES = 3;
const DEFLATE_RAW = "deflate-raw";
/**
 * Review M1: the most pixels a picture may claim (16 Mpx, 48 MiB of RGB). The server sends the
 * panel's size, at most the device's own width; a header past this is refused before inflating.
 */
const MAX_PICTURE_PIXELS = 16 * 1024 * 1024;
/** An opaque pixel's alpha in a little-endian RGBA word. */
const OPAQUE = 0xff000000;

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
  let codec: "avc" | "rgb" | null = null;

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

  // ---- raw RGB888
  let scratch: HTMLCanvasElement | null = null;
  let scratchCtx: CanvasRenderingContext2D | null = null;
  let pixels: ImageData | null = null;
  let words: Uint32Array | null = null;

  const draw = (raw: Uint8Array, width: number, height: number): void => {
    const count = width * height;
    if (raw.byteLength !== count * RGB888_BYTES) return;
    codec = "rgb";
    if (pixels === null || pixels.width !== width || pixels.height !== height) {
      pixels = new ImageData(width, height);
      words = new Uint32Array(pixels.data.buffer);
    }
    if (scratch === null) {
      scratch = document.createElement("canvas");
      scratchCtx = scratch.getContext("2d");
    }
    if (scratchCtx === null || words === null) return;
    if (scratch.width !== width || scratch.height !== height) {
      scratch.width = width;
      scratch.height = height;
    }
    // RGB → RGBA words (ImageData is little-endian RGBA: 0xAABBGGRR).
    const out = words;
    let i = 0;
    for (let p = 0; p < count; p += 1, i += RGB888_BYTES) {
      out[p] = OPAQUE | (raw[i + 2]! << 16) | (raw[i + 1]! << 8) | raw[i]!;
    }
    scratchCtx.putImageData(pixels, 0, 0);
    handlers.onPicture(scratch, width, height);
  };

  // One inflate at a time; a newer picture replaces one waiting (pictures stand alone).
  let inflating = false;
  let waiting: { packed: Uint8Array<ArrayBuffer>; width: number; height: number } | null = null;
  /** The inflated picture, reused while the size holds (drawn before the next inflate starts). */
  let inflated: Uint8Array | null = null;
  /**
   * Inflates into exactly `size` bytes; null when the bytes are not one whole picture. Review M1:
   * it stops (and cancels the stream) as soon as the output would pass `size`, so a payload that
   * inflates to more than the header says never grows the renderer's memory.
   */
  const inflate = async (packed: Uint8Array<ArrayBuffer>, size: number): Promise<Uint8Array | null> => {
    if (inflated === null || inflated.byteLength !== size) inflated = new Uint8Array(size);
    const out = inflated;
    const reader = new Blob([packed]).stream().pipeThrough(new DecompressionStream(DEFLATE_RAW)).getReader();
    let at = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (at + value.byteLength > size) {
          await reader.cancel().catch(() => undefined);
          return null;
        }
        out.set(value, at);
        at += value.byteLength;
      }
    } catch {
      return null;
    }
    return at === size ? out : null;
  };
  const inflateNext = (): void => {
    const next = waiting;
    waiting = null;
    if (next === null || closed) return;
    inflating = true;
    void inflate(next.packed, next.width * next.height * RGB888_BYTES)
      .then((raw) => {
        if (!closed && raw !== null) draw(raw, next.width, next.height);
      })
      .finally(() => {
        inflating = false;
        inflateNext();
      });
  };

  const onImage = (bytes: Uint8Array<ArrayBuffer>): void => {
    if (bytes.byteLength <= IMAGE_HEADER_BYTES || bytes[1] !== DEVICE_IMAGE_RGB888_DEFLATE) return;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint16(2);
    const height = view.getUint16(4);
    if (width === 0 || height === 0 || width * height > MAX_PICTURE_PIXELS) return;
    waiting = { packed: bytes.subarray(IMAGE_HEADER_BYTES), width, height };
    if (!inflating) inflateNext();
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
      inflated = null;
      pixels = null;
      words = null;
      if (scratch !== null) {
        // Releases the backing store now rather than at the next GC.
        scratch.width = 0;
        scratch.height = 0;
      }
      scratch = null;
      scratchCtx = null;
      closeDecoder();
      // Review I2: every handler goes, so a socket that is still closing holds none of ours.
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) ws.close();
    },
  };
};
