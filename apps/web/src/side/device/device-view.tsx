import { DEVICE_PATH, DEVICE_WIDTH_PARAM, type DeviceInputEvent, type DeviceScreen } from "@aftermath/contracts";
import {
  ArrowLeftIcon,
  CircleIcon,
  LockIcon,
  PowerIcon,
  RotateCwIcon,
  SquareIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import {
  type KeyboardEvent,
  type PointerEvent,
  type WheelEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import { call } from "@/data/connection";
import { type DeviceStream, type EndReason, openDeviceStream } from "./decoder";
import {
  type DeviceRef,
  NOTICE_DEVICE_GONE,
  NOTICE_STREAM_LOST,
  closeDevice,
  sessionLost,
  sessionTakenOver,
} from "./device-store";
import {
  type Orientation,
  type QuarterTurns,
  TURN_OF,
  fitBox,
  isOrientation,
  nextOrientation,
  toDevicePoint,
} from "./input-map";

/*
 * A live device: one canvas sized by the device's aspect (letterboxed in the body), the stream's
 * pictures drawn upright into it, pointer and key input mapped to the device, and the button row.
 * The socket lives exactly as long as this view is mounted: the column mounts only the active
 * chat's active tab, so a hidden tab (another chat, another tab, the column closed) has no socket,
 * and the server pauses the device's stream (contracts: "with no socket the stream is paused").
 */

const BUTTONS: Record<DeviceRef["platform"], readonly { name: "home" | "lock" | "back" | "overview" | "power"; label: string; icon: LucideIcon }[]> = {
  // Siri stays off the row (spec Goals 3).
  ios: [
    { name: "home", label: "Home", icon: CircleIcon },
    { name: "lock", label: "Lock", icon: LockIcon },
  ],
  android: [
    { name: "back", label: "Back", icon: ArrowLeftIcon },
    { name: "home", label: "Home", icon: CircleIcon },
    { name: "overview", label: "Overview", icon: SquareIcon },
    { name: "power", label: "Power", icon: PowerIcon },
  ],
};

/** Keys whose `key` is not one character but that the device types. */
const SPECIAL_KEYS: Record<string, string> = { Enter: "\n", Backspace: "\b" };
/** A wheel gesture ends (the finger lifts) after this long without a wheel event. */
const WHEEL_END_MS = 120;
/** Reconnects of one grant after a stream failure before the picker shows. */
const STREAM_RETRIES = 1;
/** After this many pictures without a failure the retry budget is whole again. */
const HEALTHY_PICTURES = 30;

/**
 * The stream's WebSocket URL on the server's own host with the `/device` path, `null` for anything
 * else. Token-free: the capability in the path's query is the authority.
 */
const streamUrl = (path: string, width: number | null): string | null => {
  try {
    const config = window.aftermath;
    if (!config) return null;
    const server = new URL(config.serverUrl);
    const url = new URL(path, server);
    if (url.host !== server.host || url.pathname !== DEVICE_PATH) return null;
    url.protocol = server.protocol === "wss:" || server.protocol === "https:" ? "wss:" : "ws:";
    if (width !== null) url.searchParams.set(DEVICE_WIDTH_PARAM, String(width));
    return url.toString();
  } catch {
    return null;
  }
};

const send = (deviceSessionId: string, event: DeviceInputEvent): void => {
  void call((c) => c.DeviceInput({ deviceSessionId, event }));
};

interface Gesture {
  readonly pointerId: number;
}

interface WheelGesture {
  readonly startX: number;
  readonly startY: number;
  dx: number;
  dy: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export function DeviceView({
  tabId,
  device,
  deviceSessionId,
  stream,
  screen: initialScreen,
  attempt,
  chatKey,
}: {
  tabId: string;
  device: DeviceRef;
  deviceSessionId: string;
  stream: string;
  screen: DeviceScreen;
  attempt: number;
  chatKey: string;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [screen, setScreen] = useState<DeviceScreen>(initialScreen);
  /** iOS: the server's orientation. Android: the last rotation this view asked for. */
  const [orientation, setOrientation] = useState<Orientation>("portrait");
  /** The shown picture's size in pixels after the turn (the canvas's backing size). */
  const [picture, setPicture] = useState<{ width: number; height: number } | null>(null);
  const [box, setBox] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  /** Bumped to open the socket again (a stream failure, a decoder error). */
  const [connection, setConnection] = useState(0);
  const retries = useRef(STREAM_RETRIES);
  const frames = useRef(0);
  const gesture = useRef<Gesture | null>(null);
  const wheel = useRef<WheelGesture | null>(null);
  const orientationRef = useRef(orientation);
  orientationRef.current = orientation;
  const pictureRef = useRef(picture);
  pictureRef.current = picture;

  /**
   * Quarter turns from the portrait input surface to what the canvas shows. iOS pictures are
   * always portrait (the canvas turns them); an Android picture already follows the display, so
   * it is drawn as it comes and only the mapping turns.
   */
  const drawTurns = (o: Orientation): QuarterTurns => (device.platform === "ios" ? TURN_OF[o] : 0);
  const mapTurns = (o: Orientation, shown: { width: number; height: number } | null): QuarterTurns => {
    if (device.platform === "ios") return TURN_OF[o];
    // The emulator's screenshot follows its display: a picture with the surface's aspect is
    // unturned; a turned one is turned the way the view last rotated (unverified on a device).
    const portraitScreen = screen.height >= screen.width;
    const portraitPicture = shown === null || shown.height >= shown.width;
    if (portraitScreen === portraitPicture) return 0;
    return TURN_OF[o] % 2 === 1 ? TURN_OF[o] : 3;
  };

  // The body's size: the canvas is the largest box of the picture's aspect inside it.
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (body === null) return;
    const measure = (): void => {
      const r = body.getBoundingClientRect();
      setBox((prev) => (prev.width === r.width && prev.height === r.height ? prev : { width: r.width, height: r.height }));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    measure();
    return () => observer.disconnect();
  }, []);

  // The socket: open while mounted; the server pauses the device's stream once it closes.
  useEffect(() => {
    const body = bodyRef.current;
    const width =
      device.platform === "android" && body !== null
        ? Math.max(1, Math.round(body.getBoundingClientRect().width * window.devicePixelRatio))
        : null;
    const url = streamUrl(stream, width);
    if (url === null) {
      sessionLost(tabId, attempt, NOTICE_STREAM_LOST);
      return;
    }
    let current: DeviceStream | null = null;
    const retry = (): boolean => {
      if (retries.current <= 0) return false;
      retries.current -= 1;
      setConnection((n) => n + 1);
      return true;
    };
    current = openDeviceStream(url, {
      onScreen: (next, o) => {
        setScreen((prev) => (prev.width === next.width && prev.height === next.height && prev.scale === next.scale ? prev : next));
        // Android's server-side orientation is always the boot's: the view's own rotation wins.
        if (device.platform === "ios" && isOrientation(o)) setOrientation(o);
      },
      onPicture: (source, w, h) => {
        const canvas = canvasRef.current;
        const ctx = canvas?.getContext("2d") ?? null;
        if (canvas === null || ctx === null) return;
        const turns = drawTurns(orientationRef.current);
        const odd = turns % 2 === 1;
        const cw = odd ? h : w;
        const ch = odd ? w : h;
        if (canvas.width !== cw || canvas.height !== ch) {
          canvas.width = cw;
          canvas.height = ch;
        }
        const shown = pictureRef.current;
        if (shown === null || shown.width !== cw || shown.height !== ch) setPicture({ width: cw, height: ch });
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        if (turns === 1) ctx.setTransform(0, 1, -1, 0, cw, 0);
        else if (turns === 2) ctx.setTransform(-1, 0, 0, -1, cw, ch);
        else if (turns === 3) ctx.setTransform(0, -1, 1, 0, 0, ch);
        ctx.drawImage(source, 0, 0, w, h);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        frames.current += 1;
        if (frames.current % HEALTHY_PICTURES === 0) retries.current = STREAM_RETRIES;
        rootRef.current?.setAttribute("data-frames", String(frames.current));
        rootRef.current?.setAttribute("data-codec", current?.codec() ?? "");
      },
      onDropped: () => undefined,
      onEnded: (reason: EndReason) => {
        switch (reason) {
          case "stream-failed":
            // The capability stays valid: one more socket with it.
            if (!retry()) sessionLost(tabId, attempt, NOTICE_STREAM_LOST);
            return;
          case "taken-over":
            sessionTakenOver(tabId, attempt, chatKey);
            return;
          case "device-gone":
            sessionLost(tabId, attempt, NOTICE_DEVICE_GONE);
            return;
          case "closed":
          case "server-stopping":
            sessionLost(tabId, attempt);
            return;
        }
      },
      onLost: (opened, replaced) => {
        if (replaced) return;
        // Never opened: the server refused the capability (404): the session is over.
        if (!opened || !retry()) sessionLost(tabId, attempt, NOTICE_STREAM_LOST);
      },
      onDecodeError: () => {
        // A new socket starts at a keyframe.
        current?.close();
        if (!retry()) sessionLost(tabId, attempt, NOTICE_STREAM_LOST);
      },
    });
    return () => current?.close();
    // `drawTurns` reads only the platform and the orientation ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabId, attempt, stream, chatKey, device.platform, connection]);

  // A rotation turns what is already drawn on the next picture; iOS sends one at once.
  const turnsShown = mapTurns(orientation, picture);

  const devicePoint = (clientX: number, clientY: number): { x: number; y: number } | null => {
    const canvas = canvasRef.current;
    if (canvas === null) return null;
    const r = canvas.getBoundingClientRect();
    return toDevicePoint(clientX, clientY, r, mapTurns(orientationRef.current, pictureRef.current), screen);
  };

  const touch = (phase: "down" | "move" | "up", clientX: number, clientY: number): void => {
    const p = devicePoint(clientX, clientY);
    if (p !== null) send(deviceSessionId, { type: "touch", phase, x: p.x, y: p.y });
  };

  const onPointerDown = (e: PointerEvent<HTMLCanvasElement>): void => {
    if (e.button !== 0 || gesture.current !== null) return;
    e.currentTarget.focus();
    e.currentTarget.setPointerCapture(e.pointerId);
    gesture.current = { pointerId: e.pointerId };
    touch("down", e.clientX, e.clientY);
  };
  const onPointerMove = (e: PointerEvent<HTMLCanvasElement>): void => {
    if (gesture.current?.pointerId !== e.pointerId) return;
    touch("move", e.clientX, e.clientY);
  };
  const endPointer = (e: PointerEvent<HTMLCanvasElement>): void => {
    if (gesture.current?.pointerId !== e.pointerId) return;
    gesture.current = null;
    touch("up", e.clientX, e.clientY);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };

  // A wheel is a finger drag: down where the pointer is, moved against the wheel, up once it rests.
  const onWheel = (e: WheelEvent<HTMLCanvasElement>): void => {
    if (gesture.current !== null) return;
    let w = wheel.current;
    if (w === null) {
      w = { startX: e.clientX, startY: e.clientY, dx: 0, dy: 0, timer: null };
      wheel.current = w;
      touch("down", w.startX, w.startY);
    }
    w.dx -= e.deltaX;
    w.dy -= e.deltaY;
    touch("move", w.startX + w.dx, w.startY + w.dy);
    if (w.timer !== null) clearTimeout(w.timer);
    const g = w;
    g.timer = setTimeout(() => {
      wheel.current = null;
      touch("up", g.startX + g.dx, g.startY + g.dy);
    }, WHEEL_END_MS);
  };
  useEffect(
    () => () => {
      const w = wheel.current;
      if (w?.timer != null) clearTimeout(w.timer);
      wheel.current = null;
    },
    [],
  );

  const onKeyDown = (e: KeyboardEvent<HTMLCanvasElement>): void => {
    // App shortcuts stay the app's; Tab keeps moving focus.
    if (e.metaKey || e.ctrlKey || e.altKey || e.nativeEvent.isComposing) return;
    const text = e.key.length === 1 ? e.key : SPECIAL_KEYS[e.key];
    if (text === undefined) return;
    e.preventDefault();
    send(deviceSessionId, { type: "key", text });
  };

  const rotate = useCallback(() => {
    const to = nextOrientation(orientationRef.current);
    send(deviceSessionId, { type: "rotate", to });
    // Android reports no orientation: the view keeps the one it asked for.
    if (device.platform === "android") setOrientation(to);
  }, [deviceSessionId, device.platform]);

  // Before the first picture the box takes the surface's aspect, turned like the picture will be.
  const odd = drawTurns(orientation) % 2 === 1;
  const aspect =
    picture !== null ? picture.width / picture.height : odd ? screen.height / screen.width : screen.width / screen.height;
  const fitted = fitBox(box.width, box.height, aspect);

  return (
    <div
      ref={rootRef}
      data-testid="device-view"
      data-platform={device.platform}
      data-session-id={deviceSessionId}
      data-orientation={orientation}
      data-turns={turnsShown}
      data-frames="0"
      className="flex h-full min-h-0 flex-col"
    >
      <div className="flex h-8 shrink-0 items-center gap-1 px-2 text-xs text-text-muted">
        <span data-testid="device-name" className="min-w-0 flex-1 truncate text-text">
          {device.name}
        </span>
        {BUTTONS[device.platform].map((b) => {
          const Icon = b.icon;
          return (
            <Button
              key={b.name}
              data-testid="device-button"
              data-name={b.name}
              variant="ghost"
              size="icon-xs"
              aria-label={b.label}
              title={b.label}
              onClick={() => send(deviceSessionId, { type: "button", name: b.name })}
              className="text-text-muted hover:text-text"
            >
              <Icon aria-hidden />
            </Button>
          );
        })}
        <Button
          data-testid="device-rotate"
          variant="ghost"
          size="icon-xs"
          aria-label="Rotate"
          title="Rotate"
          onClick={rotate}
          className="text-text-muted hover:text-text"
        >
          <RotateCwIcon aria-hidden />
        </Button>
        <Button
          data-testid="device-close"
          variant="ghost"
          size="icon-xs"
          aria-label="Close device"
          title="Close device"
          onClick={() => closeDevice(tabId)}
          className="text-text-muted hover:text-text"
        >
          <XIcon aria-hidden />
        </Button>
      </div>
      <div ref={bodyRef} className="flex min-h-0 flex-1 items-center justify-center overflow-hidden pb-2 pr-2">
        <canvas
          ref={canvasRef}
          data-testid="device-canvas"
          tabIndex={0}
          aria-label={`${device.name} screen`}
          width={0}
          height={0}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endPointer}
          onPointerCancel={endPointer}
          onLostPointerCapture={endPointer}
          onWheel={onWheel}
          onKeyDown={onKeyDown}
          onContextMenu={(e) => e.preventDefault()}
          style={{ width: fitted.width, height: fitted.height }}
          className="touch-none rounded-md bg-black outline-none focus-visible:ring-1 focus-visible:ring-border"
        />
      </div>
    </div>
  );
}
