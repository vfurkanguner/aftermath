/*
 * Where a pointer on the Device tab's canvas lands on the device (plan Review Focus 5).
 *
 * The device takes touches in its input units, portrait, whatever the UI orientation
 * (`DeviceScreen`: iOS points, Android pixels). The picture the stream carries is portrait for
 * iOS (the simulator's framebuffer never rotates: a rotated UI is drawn sideways into it) and may
 * already be turned for Android (the emulator's screenshot follows its display). The canvas shows
 * the picture upright, so a pointer is mapped back through the turn the canvas applied, then
 * scaled from shares of the picture to input units. The canvas's CSS box has the picture's exact
 * aspect (letterboxed by layout, never stretched), so shares of the box are shares of the picture.
 */

export type Orientation = "portrait" | "portrait-upside-down" | "landscape-left" | "landscape-right";

export const ORIENTATIONS: readonly Orientation[] = [
  "portrait",
  "landscape-left",
  "portrait-upside-down",
  "landscape-right",
];

/** Quarter turns clockwise the canvas applies to a portrait picture to show it upright. */
export type QuarterTurns = 0 | 1 | 2 | 3;

/**
 * The turn that shows a portrait framebuffer upright, as the simulator draws it: in
 * `landscape-left` the UI's top lies along the framebuffer's right edge, so the picture turns a
 * quarter clockwise; `landscape-right` the other way (measured: E2E `device-input-mapping`).
 */
export const TURN_OF: Readonly<Record<Orientation, QuarterTurns>> = {
  portrait: 0,
  "landscape-left": 1,
  "portrait-upside-down": 2,
  "landscape-right": 3,
};

/**
 * Android: the quarter turns (clockwise) from the portrait touch surface to the picture the
 * emulator sends, which comes already turned. Measured (Task 4, device-android-rotate-ack): in
 * `landscape-left` the portrait top lies along the picture's left edge, so the picture is the
 * surface turned a quarter counter-clockwise; touches stay in portrait pixels.
 */
export const ANDROID_TURN_OF: Readonly<Record<Orientation, QuarterTurns>> = {
  portrait: 0,
  "landscape-left": 3,
  "portrait-upside-down": 2,
  "landscape-right": 1,
};

export const isOrientation = (value: string): value is Orientation =>
  (ORIENTATIONS as readonly string[]).includes(value);

/**
 * The rotate button's cycle: portrait, landscape left, landscape right. Upside down is left out:
 * an iPhone's UI does not turn to it, so the press would change nothing.
 */
const ROTATE_CYCLE: readonly Orientation[] = ["portrait", "landscape-left", "landscape-right"];

/** The next orientation of the rotate button (from upside down: portrait). */
export const nextOrientation = (o: Orientation): Orientation =>
  ROTATE_CYCLE[(ROTATE_CYCLE.indexOf(o) + 1) % ROTATE_CYCLE.length]!;

export const isLandscape = (o: Orientation): boolean => o === "landscape-left" || o === "landscape-right";

/** Shares (0..1) of the shown picture → shares of the unturned (portrait) picture. */
export const unturn = (u: number, v: number, turns: QuarterTurns): { x: number; y: number } => {
  switch (turns) {
    case 0:
      return { x: u, y: v };
    // Shown = picture turned a quarter clockwise: picture (x, y) shows at (1 - y, x).
    case 1:
      return { x: v, y: 1 - u };
    case 2:
      return { x: 1 - u, y: 1 - v };
    // Shown = picture turned a quarter counter-clockwise: picture (x, y) shows at (y, 1 - x).
    case 3:
      return { x: 1 - v, y: u };
  }
};

const clamp01 = (n: number): number => Math.min(1, Math.max(0, n));

export interface Box {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/**
 * A client point over the canvas → a device point in input units, portrait. `turns` is the
 * quarter turns the canvas applied to the portrait picture it shows.
 */
export const toDevicePoint = (
  clientX: number,
  clientY: number,
  box: Box,
  turns: QuarterTurns,
  screen: { readonly width: number; readonly height: number },
): { x: number; y: number } => {
  const u = clamp01((clientX - box.left) / Math.max(1, box.width));
  const v = clamp01((clientY - box.top) / Math.max(1, box.height));
  const p = unturn(u, v, turns);
  return { x: p.x * screen.width, y: p.y * screen.height };
};

/** The largest box of `aspect` (width / height) that fits `w × h`. */
export const fitBox = (w: number, h: number, aspect: number): { width: number; height: number } => {
  if (w <= 0 || h <= 0 || !(aspect > 0)) return { width: 0, height: 0 };
  return w / h > aspect ? { width: h * aspect, height: h } : { width: w, height: w / aspect };
};
