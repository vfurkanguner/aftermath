import { MCP_APP_PROTOCOL } from "@aftermath/contracts";

/*
 * MCP Apps, the host side of a view's JSON-RPC 2.0 over postMessage (SEP-1865, spec 2026-01-26;
 * spec 2026-12-07-mcp-apps-design §3.5). Pure: the component hands it the frame's messages and a
 * `post` to answer with; every capability is a `BridgeHost` callback. Nothing here trusts the view:
 * unknown methods are errors, params are read defensively.
 */

export type DisplayMode = "inline" | "fullscreen";
export const DISPLAY_MODES: ReadonlyArray<DisplayMode> = ["inline", "fullscreen"];

export interface HostContext {
  readonly theme: "dark";
  readonly styles: { readonly variables: Readonly<Record<string, string>> };
  readonly displayMode: DisplayMode;
  readonly availableDisplayModes: ReadonlyArray<DisplayMode>;
  readonly containerDimensions: { readonly width: number; readonly maxHeight: number };
  readonly locale: string;
  readonly timeZone: string;
  readonly platform: "desktop";
  readonly toolInfo: { readonly id: string; readonly tool: { readonly name: string; readonly description: string; readonly inputSchema: { readonly type: "object" } } };
}

export interface BridgeHost {
  readonly context: () => HostContext;
  readonly interactive: boolean;
  readonly callTool: (name: string, args: unknown) => Promise<unknown>;
  readonly readResource: (uri: string) => Promise<unknown>;
  readonly openLink: (url: string) => Promise<void>;
  readonly message: (text: string) => Promise<void>;
  readonly modelContext: (text: string) => Promise<void>;
  /** The mode the host now shows the view in. */
  readonly requestDisplayMode: (mode: DisplayMode) => DisplayMode;
  readonly sizeChanged: (width: number | null, height: number | null) => void;
  /** The view finished its handshake: the host sends it the tool's input and result. */
  readonly initialized: () => void;
}

/** A JSON-RPC error the view reads (spec: implementation-defined `-32000`, or the standard codes). */
export class BridgeError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const DENIED = -32000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The text of a `ui/message` / `ui/update-model-context` content (a block or a block list). */
export const textOf = (content: unknown): string => {
  const blocks = Array.isArray(content) ? content : [content];
  return blocks
    .flatMap((b) => (isRecord(b) && b["type"] === "text" && typeof b["text"] === "string" ? [b["text"]] : []))
    .join("\n");
};

/** Only http(s) links leave the app. */
export const safeLink = (url: unknown): string | null => {
  if (typeof url !== "string") return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
};

export interface Bridge {
  /** One message from the view's own window. */
  readonly receive: (data: unknown) => void;
  /** A notification to the view. */
  readonly notify: (method: string, params: unknown) => void;
  /** A request to the view (`ui/resource-teardown`); resolves on its answer or after `timeoutMs`. */
  readonly request: (method: string, params: unknown, timeoutMs: number) => Promise<void>;
  readonly isInitialized: () => boolean;
}

export const makeBridge = (host: BridgeHost, post: (message: unknown) => void): Bridge => {
  let initialized = false;
  let nextId = 1;
  const waiting = new Map<number | string, () => void>();

  const answer = (id: unknown, result: unknown) => post({ jsonrpc: "2.0", id, result });
  const fail = (id: unknown, code: number, message: string) => post({ jsonrpc: "2.0", id, error: { code, message } });

  const handle = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    switch (method) {
      case "ui/initialize":
        return {
          protocolVersion: MCP_APP_PROTOCOL,
          hostInfo: { name: "Aftermath", version: "1" },
          hostCapabilities: {
            openLinks: {},
            logging: {},
            ...(host.interactive ? { serverTools: {}, serverResources: {} } : {}),
          },
          hostContext: host.context(),
        };
      case "ping":
        return {};
      case "tools/call": {
        if (!host.interactive) throw new BridgeError(DENIED, "This view is read-only.");
        if (typeof params["name"] !== "string") throw new BridgeError(INVALID_PARAMS, "A tool name is required.");
        return host.callTool(params["name"], params["arguments"] ?? {});
      }
      case "resources/read": {
        if (!host.interactive) throw new BridgeError(DENIED, "This view is read-only.");
        if (typeof params["uri"] !== "string") throw new BridgeError(INVALID_PARAMS, "A uri is required.");
        return host.readResource(params["uri"]);
      }
      case "ui/open-link": {
        const url = safeLink(params["url"]);
        if (url === null) throw new BridgeError(DENIED, "Invalid URL");
        await host.openLink(url);
        return {};
      }
      case "ui/message": {
        const text = textOf(params["content"]);
        if (text.trim() === "") throw new BridgeError(INVALID_PARAMS, "Invalid message format");
        await host.message(text);
        return {};
      }
      case "ui/update-model-context": {
        const structured = isRecord(params["structuredContent"]) ? JSON.stringify(params["structuredContent"]) : "";
        await host.modelContext([textOf(params["content"]), structured].filter((t) => t !== "").join("\n"));
        return {};
      }
      case "ui/request-display-mode": {
        const mode = params["mode"];
        const wanted: DisplayMode = mode === "fullscreen" ? "fullscreen" : "inline";
        return { mode: host.requestDisplayMode(wanted) };
      }
      default:
        throw new BridgeError(METHOD_NOT_FOUND, "Method not found");
    }
  };

  const onNotification = (method: string, params: Record<string, unknown>) => {
    if (method === "ui/notifications/initialized") {
      if (initialized) return;
      initialized = true;
      host.initialized();
    } else if (method === "ui/notifications/size-changed") {
      const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
      host.sizeChanged(num(params["width"]), num(params["height"]));
    }
    // `notifications/message` (logging) and anything else: dropped.
  };

  return {
    receive: (data) => {
      if (!isRecord(data) || data["jsonrpc"] !== "2.0") return;
      const id = data["id"];
      const method = data["method"];
      const params = isRecord(data["params"]) ? data["params"] : {};
      if (typeof method !== "string") {
        // An answer to one of our requests.
        if ((typeof id === "number" || typeof id === "string") && waiting.has(id)) {
          waiting.get(id)?.();
          waiting.delete(id);
        }
        return;
      }
      if (id === undefined || id === null) {
        onNotification(method, params);
        return;
      }
      if (typeof id !== "number" && typeof id !== "string") return;
      handle(method, params).then(
        (result) => answer(id, result ?? {}),
        (error: unknown) =>
          error instanceof BridgeError
            ? fail(id, error.code, error.message)
            : fail(id, DENIED, error instanceof Error && error.message !== "" ? error.message : "Request failed"),
      );
    },
    notify: (method, params) => post({ jsonrpc: "2.0", method, params }),
    request: (method, params, timeoutMs) =>
      new Promise<void>((resolve) => {
        const id = `host-${nextId++}`;
        const timer = setTimeout(() => {
          waiting.delete(id);
          resolve();
        }, timeoutMs);
        waiting.set(id, () => {
          clearTimeout(timer);
          resolve();
        });
        post({ jsonrpc: "2.0", id, method, params });
      }),
    isInitialized: () => initialized,
  };
};
