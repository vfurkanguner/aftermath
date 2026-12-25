import { createElement, StrictMode, useEffect } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

/*
 * Voice mode and the overlay that shows it: it lasts as long as the overlay's panel does. React
 * itself runs the overlay's effect here, in StrictMode as `main.tsx` does: a development build
 * sets every effect up, cleans it up and sets it up again.
 */

vi.mock("@/remote/remote-config", () => ({ isRemoteWindow: () => false }));
vi.mock("./recorder", () => ({
  MicrophoneError: class extends Error {},
  startRecorder: async () => ({ finish: () => Promise.resolve(), close: () => undefined }),
}));

// The little of a page React needs to run a component that draws nothing.
const page: Record<string, unknown> = { nodeType: 9, addEventListener: () => undefined, removeEventListener: () => undefined, activeElement: null };
const container = { nodeType: 1, tagName: "DIV", nodeName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: page, addEventListener: () => undefined, removeEventListener: () => undefined, textContent: "" };
const cancel = vi.fn();
const fakeWindow = {
  document: page,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  HTMLIFrameElement: class {},
  localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
  aftermathShell: {
    dictation: { prepare: async () => ({ ok: true }), start: () => undefined, audio: () => undefined, stop: () => undefined, cancel, onEvent: () => () => undefined },
    speechOut: { speak: async () => ({ ok: true }), stop: () => undefined },
  },
};
page.defaultView = fakeWindow;
vi.stubGlobal("window", fakeWindow);
vi.stubGlobal("document", page);
vi.stubGlobal("localStorage", fakeWindow.localStorage);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { endVoiceMode, getVoiceMode, holdVoicePanel, startVoiceMode } = await import("./voice-mode");

/** The overlay's hold on its panel, as `VoiceOverlay` takes it. */
function Overlay({ panelId }: { panelId: string }) {
  useEffect(() => holdVoicePanel(panelId), [panelId]);
  return null;
}

let root: ReturnType<typeof createRoot>;
const draw = (panelId: string | null): Promise<void> =>
  act(async () => {
    root.render(createElement(StrictMode, null, panelId === null ? null : createElement(Overlay, { panelId })));
  });

beforeEach(() => {
  cancel.mockClear();
  root = createRoot(container as unknown as HTMLElement);
});
afterEach(async () => {
  endVoiceMode();
  await act(async () => root.unmount());
});

test("voice mode stays on when its overlay appears", async () => {
  startVoiceMode("p1", "t1");
  await draw("p1");
  expect(getVoiceMode()).toMatchObject({ active: true, panelId: "p1", phase: "listening" });
  expect(cancel).not.toHaveBeenCalled();
});

test("voice mode ends, and the microphone closes, when its overlay goes away", async () => {
  startVoiceMode("p1", "t1");
  await draw("p1");
  await draw(null);
  expect(getVoiceMode().active).toBe(false);
  expect(cancel).toHaveBeenCalledTimes(1);
});
