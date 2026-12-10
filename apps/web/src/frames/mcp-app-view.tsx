import type { McpAppOpened } from "@aftermath/contracts";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { call } from "@/data/connection";
import type { PartView, TurnState } from "@/data/thread-view";
import { cn } from "@/lib/utils";
import { type Bridge, BridgeError, DISPLAY_MODES, type DisplayMode, type HostContext, makeBridge } from "./mcp-app-bridge";
import { canRender, frameSrc, SandboxedFrame } from "./sandboxed-frame";
import { Icon } from "@/components/ui/icon";

/*
 * MCP Apps (spec 2026-12-07 §1, §3.5): a tool call's view, inline under its row, rendered as soon as
 * the tool runs. The frame is the shared sandboxed one; this component is the host side of the view's
 * JSON-RPC (`mcp-app-bridge.ts`), accepting messages only from the frame's own window.
 */

type ToolPart = Extract<PartView, { kind: "tool" }>;

const START_HEIGHT = 160;
const MIN_HEIGHT = 48;
const INLINE_MAX_VH = 0.8;
/**
 * Full screen fills the chat column's height in place: the turn list positions rows with a
 * transform (so `position: fixed` would be the row's), and moving the frame elsewhere would reload it.
 */
const FULLSCREEN_VH = 0.86;
const TEARDOWN_WAIT_MS = 500;
const LOADING = "Loading the view…";
const FAILED = "This view could not be shown.";

/** The spec's standard variables from Aftermath's own tokens (dark only). */
const STYLE_VARIABLES: ReadonlyArray<readonly [string, string]> = [
  ["--color-background-primary", "--surface"],
  ["--color-background-secondary", "--surface-2"],
  ["--color-text-primary", "--text"],
  ["--color-text-secondary", "--text-muted"],
  ["--color-border-primary", "--border"],
  ["--color-text-danger", "--danger"],
  ["--color-text-success", "--ok"],
];

const hostVariables = (): Record<string, string> => {
  const style = getComputedStyle(document.documentElement);
  const out: Record<string, string> = { "--font-sans": style.fontFamily || "system-ui, sans-serif" };
  for (const [spec, own] of STYLE_VARIABLES) {
    const value = style.getPropertyValue(own).trim();
    if (value !== "") out[spec] = value;
  }
  return out;
};

const messageOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "message" in error && typeof error.message === "string" ? error.message : "Request failed";

/** A result as the view reads it when the server kept none (a failed or refused call): the row's text. */
const textResult = (part: ToolPart) => ({ content: [{ type: "text", text: part.output ?? "" }], isError: part.isError });

type State = { readonly phase: "loading" } | { readonly phase: "ready"; readonly src: string; readonly opened: McpAppOpened } | { readonly phase: "failed" };

export function McpAppView({ threadId, part, turnState }: { threadId: string; part: ToolPart; turnState: TurnState }) {
  const [state, setState] = useState<State>({ phase: "loading" });
  const [height, setHeight] = useState(START_HEIGHT);
  const [mode, setMode] = useState<DisplayMode>("inline");
  const frame = useRef<HTMLIFrameElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const bridgeRef = useRef<Bridge | null>(null);
  const sentResult = useRef(false);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const toolCallId = part.toolCallId;

  useEffect(() => {
    let live = true;
    void call((c) => c.OpenMcpApp({ threadId, toolCallId })).then((r) => {
      if (!live) return;
      const src = r.ok ? frameSrc(r.value.url) : null;
      setState(r.ok && src !== null ? { phase: "ready", src, opened: r.value } : { phase: "failed" });
    });
    return () => {
      live = false;
    };
  }, [threadId, toolCallId]);

  const opened = state.phase === "ready" ? state.opened : null;
  const done = part.output !== null;
  const ended = turnState !== "running";

  /**
   * The newest stored result the server gave, and whether it was read after the tool finished
   * (`final`). Kept apart from the handshake: a result read before the view finished its handshake
   * is sent once it does, never dropped for the row's text.
   */
  const latest = useRef<{ result: McpAppOpened["toolResult"]; final: boolean }>({ result: null, final: false });

  /** The tool's result for the view, once: the server's stored one, else the row's text. */
  const sendResult = () => {
    const bridge = bridgeRef.current;
    if (bridge === null || !bridge.isInitialized() || sentResult.current) return;
    const stored = latest.current.result;
    // The tool finished but its stored result is still being read: that read sends it.
    if (stored === null && part.output !== null && !latest.current.final) return;
    if (stored === null && part.output === null) {
      if (ended) {
        sentResult.current = true;
        bridge.notify("ui/notifications/tool-cancelled", { reason: "The tool call did not finish." });
      }
      return;
    }
    sentResult.current = true;
    bridge.notify("ui/notifications/tool-result", stored ?? textResult(part));
  };
  const sendResultRef = useRef(sendResult);
  sendResultRef.current = sendResult;

  // The bridge lives as long as the frame; messages count only from that frame's own window.
  useEffect(() => {
    if (opened === null) return;
    const post = (message: unknown) => frame.current?.contentWindow?.postMessage(message, "*");
    const context = (): HostContext => ({
      theme: "dark",
      styles: { variables: hostVariables() },
      displayMode: modeRef.current,
      availableDisplayModes: DISPLAY_MODES,
      containerDimensions: {
        width: frame.current?.clientWidth ?? 600,
        maxHeight: Math.round(window.innerHeight * INLINE_MAX_VH),
      },
      locale: navigator.language,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      platform: "desktop",
      toolInfo: { id: toolCallId, tool: { name: opened.toolName, description: opened.toolDescription, inputSchema: { type: "object" } } },
    });
    const rpc = <A,>(run: Promise<{ ok: true; value: A } | { ok: false; error: unknown }>): Promise<A> =>
      run.then((r) => {
        if (r.ok) return r.value;
        throw new BridgeError(-32000, messageOf(r.error));
      });
    const bridge = makeBridge(
      {
        context,
        interactive: opened.interactive,
        callTool: (name, args) =>
          rpc(call((c) => c.McpAppCallTool({ threadId, toolCallId, name, arguments: (args ?? {}) as never }))).then((v) => v.result),
        readResource: (uri) => rpc(call((c) => c.McpAppReadResource({ threadId, toolCallId, uri }))).then((v) => v.result),
        // The main's window-open rule sends http(s) to the OS browser and opens nothing in the app.
        openLink: async (url) => {
          window.open(url, "_blank", "noopener,noreferrer");
        },
        message: (text) => rpc(call((c) => c.McpAppMessage({ threadId, toolCallId, text }))).then(() => undefined),
        modelContext: (text) => rpc(call((c) => c.McpAppModelContext({ threadId, toolCallId, text }))).then(() => undefined),
        requestDisplayMode: (wanted) => {
          setMode(wanted);
          return wanted;
        },
        sizeChanged: (_width, h) => {
          if (h !== null) setHeight(Math.max(MIN_HEIGHT, Math.ceil(h)));
        },
        initialized: () => {
          bridge.notify("ui/notifications/tool-input", { arguments: opened.toolInput ?? {} });
          sendResultRef.current();
        },
      },
      post,
    );
    bridgeRef.current = bridge;
    const onMessage = (event: MessageEvent) => {
      if (frame.current === null || event.source !== frame.current.contentWindow) return;
      bridge.receive(event.data);
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
      if (bridge.isInitialized()) void bridge.request("ui/resource-teardown", { reason: "closed" }, TEARDOWN_WAIT_MS);
      bridgeRef.current = null;
      sentResult.current = false;
    };
  }, [opened, threadId, toolCallId]);

  // The tool finished (or its turn ended) after the view started: its result follows.
  useEffect(() => {
    if (opened === null) return;
    if (opened.toolResult !== null) latest.current = { result: opened.toolResult, final: true };
    if (!done && !ended) return;
    if (!done || latest.current.final) {
      sendResultRef.current();
      return;
    }
    let live = true;
    void call((c) => c.OpenMcpApp({ threadId, toolCallId })).then((r) => {
      if (!live) return;
      latest.current = { result: r.ok ? r.value.toolResult : null, final: true };
      sendResultRef.current();
    });
    return () => {
      live = false;
    };
  }, [opened, done, ended, threadId, toolCallId]);

  // The view hears its display mode change.
  useEffect(() => {
    const bridge = bridgeRef.current;
    if (bridge !== null && bridge.isInitialized()) bridge.notify("ui/notifications/host-context-changed", { displayMode: mode });
    if (mode !== "fullscreen") return;
    card.current?.scrollIntoView({ block: "start" });
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMode("inline");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mode]);

  if (!canRender()) return null;
  const fullscreen = mode === "fullscreen";
  const inlineMax = Math.round(window.innerHeight * INLINE_MAX_VH);
  return (
    <div
      ref={card}
      data-testid="mcp-app"
      data-state={state.phase}
      data-mode={mode}
      data-interactive={opened?.interactive === true ? "true" : "false"}
      className={cn(
        "not-prose my-2 overflow-hidden rounded-lg bg-surface",
        opened?.prefersBorder !== false && "border border-border",
        fullscreen && "shadow-2xl",
      )}
    >
      <div className="flex items-center gap-1 border-b border-border px-2 py-1 text-xs text-text-muted">
        <span className="min-w-0 flex-1 truncate" title={part.app?.resourceUri}>
          {part.app?.server ?? "App"} · {opened?.toolName ?? part.name}
        </span>
        {opened !== null ? (
          <Button
            type="button"
            data-testid="mcp-app-mode"
            variant="ghost"
            size="icon-xs"
            aria-label={fullscreen ? "Exit full screen" : "Full screen"}
            onClick={() => setMode(fullscreen ? "inline" : "fullscreen")}
          >
            {fullscreen ? <Icon name="minimize" size="auto" /> : <Icon name="maximize" size="auto" />}
          </Button>
        ) : null}
      </div>
      {state.phase === "ready" ? (
        <div>
          <SandboxedFrame
            ref={frame}
            testId="mcp-app-frame"
            src={state.src}
            title={`${part.app?.server ?? "App"} view`}
            height={fullscreen ? Math.round(window.innerHeight * FULLSCREEN_VH) : Math.min(height, inlineMax)}
            eager
          />
        </div>
      ) : (
        <div role={state.phase === "failed" ? "alert" : "status"} className="px-3 py-4 text-xs text-text-muted">
          {state.phase === "loading" ? LOADING : FAILED}
        </div>
      )}
      {opened !== null && !opened.interactive ? (
        <div data-testid="mcp-app-read-only" className="border-t border-border px-3 py-1.5 text-xs text-text-muted">
          This view is read-only: Aftermath can't connect to {part.app?.server ?? "its server"} on its own.
        </div>
      ) : null}
    </div>
  );
}
