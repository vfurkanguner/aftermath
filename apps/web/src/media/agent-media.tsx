import { MEDIA_PATH_EXTENSIONS, type MediaSource } from "@aftermath/contracts";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { Streamdown, defaultRemarkPlugins } from "streamdown";
import { inlineCodeMediaPathsOfTree, localMediaPath, type MdNode } from "./detect";
import { mediaLoadFailed, useMediaGrant } from "./grants";
import { MediaView } from "./media-view";

interface AgentMediaContext {
  threadId: string;
  /** False while the turn runs and the part is its last, so a half-streamed path is never requested. */
  resolve: boolean;
}

const Context = createContext<AgentMediaContext | null>(null);

export function AgentMediaProvider({
  threadId,
  resolve,
  children,
}: {
  threadId: string;
  resolve: boolean;
  children: ReactNode;
}) {
  // The value must keep its identity across re-renders. A new object every render is a context
  // change: React then walks the whole (memoised) Streamdown subtree below looking for consumers,
  // on every streamed delta and for every earlier turn, so streaming cost grew with thread length.
  const value = useMemo(() => ({ threadId, resolve }), [threadId, resolve]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

const useAgentPath = (path: string | null) => {
  const ctx = useContext(Context);
  const source: MediaSource | null =
    ctx !== null && ctx.resolve && path !== null
      ? { kind: "path", threadId: ctx.threadId, path }
      : null;
  return { grant: useMediaGrant(source), source };
};

/** An image the renderer will not load: its alt and original src (never a placeholder) as plain text. */
export function TextOnlyImage({ src, alt }: ComponentProps<"img">) {
  return (
    <span data-testid="media-unavailable" className="text-text-muted">
      {alt ?? ""} {typeof src === "string" ? originalSrc(src) : ""}
    </span>
  );
}

/** A src harden accepts, carrying the original local path in `?p=`; never loaded as an image. */
const HARDEN_PLACEHOLDER = "https://aftermath.invalid/local-image";
const PLACEHOLDER_PARAM = "p";
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

interface ImageNode extends MdNode {
  url?: string;
  identifier?: string;
  title?: string | null;
}

/** `[id]: url` definitions by their normalised identifier. */
const collectDefinitions = (node: ImageNode, into: Map<string, ImageNode>): Map<string, ImageNode> => {
  if (node.type === "definition" && typeof node.identifier === "string" && !into.has(node.identifier)) {
    into.set(node.identifier, node);
  }
  for (const child of node.children ?? []) collectDefinitions(child as ImageNode, into);
  return into;
};

/**
 * `![alt][ref]` becomes a plain `image` with the definition's url, so the rewrite below sees it.
 * The definition itself is left alone: a link (`[text][ref]`) may share it.
 */
const inlineImageReferences = (node: ImageNode, definitions: Map<string, ImageNode>): void => {
  if (node.type === "imageReference" && typeof node.identifier === "string") {
    const definition = definitions.get(node.identifier);
    if (definition !== undefined && typeof definition.url === "string") {
      node.type = "image";
      node.url = definition.url;
      node.title = definition.title ?? null;
    }
    return;
  }
  for (const child of node.children ?? []) inlineImageReferences(child as ImageNode, definitions);
};

const rewriteLocalImages = (node: ImageNode): void => {
  if (node.type === "image" && typeof node.url === "string") {
    // Only a schemeless path: remote, file: and every other scheme stay as harden judges them.
    if (!HAS_SCHEME.test(node.url) && localMediaPath(node.url) !== null) {
      node.url = `${HARDEN_PLACEHOLDER}?${PLACEHOLDER_PARAM}=${encodeURIComponent(node.url)}`;
    }
    return;
  }
  for (const child of node.children ?? []) rewriteLocalImages(child as ImageNode);
};

/** The original path a placeholder src carries, or the src itself when it is not one. */
const originalSrc = (src: string): string => {
  if (!src.startsWith(`${HARDEN_PLACEHOLDER}?`)) return src;
  try {
    return new URL(src).searchParams.get(PLACEHOLDER_PARAM) ?? "";
  } catch {
    return "";
  }
};

/**
 * rehype-harden rejects a bare relative URL and rewrites `./x` to `/x`. This remark step runs
 * first: a schemeless local media path moves into a placeholder URL harden allows, so
 * `AgentImage` gets the path exactly as the agent wrote it.
 */
export const agentTextRemarkPlugins = [
  ...Object.values(defaultRemarkPlugins),
  () => (tree: MdNode) => {
    inlineImageReferences(tree, collectDefinitions(tree, new Map()));
    rewriteLocalImages(tree);
  },
];

/** Streamdown's `components.img`: never an `<img>` with the agent's own `src`. */
export function AgentImage(props: ComponentProps<"img">) {
  const ctx = useContext(Context);
  const raw = typeof props.src === "string" ? originalSrc(props.src) : "";
  const path = raw === "" ? null : localMediaPath(raw);
  const { grant, source } = useAgentPath(path);
  // Without a provider nothing can be granted: fail visibly as text.
  if (ctx === null || path === null || grant.state === "unavailable") {
    return <TextOnlyImage alt={props.alt} src={raw} />;
  }
  if (grant.state === "loading") return null;
  return (
    <span className="my-1 block">
      <MediaView
        grant={grant.grant}
        src={grant.src}
        alt={props.alt || path}
        testId="agent-media"
        pathAttr={path}
        onFailed={() => source && mediaLoadFailed(source, grant.src)}
      />
    </span>
  );
}

function StripItem({ path }: { path: string }) {
  const { grant, source } = useAgentPath(path);
  if (grant.state !== "ready") return null;
  return (
    <MediaView
      grant={grant.grant}
      src={grant.src}
      alt={path}
      testId="agent-media"
      pathAttr={path}
      onFailed={() => source && mediaLoadFailed(source, grant.src)}
    />
  );
}

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Reads the parsed tree, then empties it, so the host `Streamdown` renders nothing. The
 * parse is Streamdown's own, so fenced and indented code at any depth is never a candidate.
 */
const collectPaths = (sink: { current: string[] }) => () => (tree: MdNode) => {
  sink.current = inlineCodeMediaPathsOfTree(tree);
  tree.children = [];
};

/**
 * Media paths by settled text, so a text is parsed for them once per session: a remount (a
 * reopened thread, a virtualised row scrolling back in) reads this instead of parsing again.
 * The key is the whole text, so the cache is bounded by size as well as by count: at most
 * `MAX_CACHED_TEXTS` texts holding at most `MAX_CACHED_TEXT_BYTES` (approximate: UTF-16), the
 * least recent going first; a text larger than that is not cached (final review I2).
 */
const MAX_CACHED_TEXTS = 256;
const MAX_CACHED_TEXT_BYTES = 1024 * 1024;
const UTF16_BYTES = 2;
const pathsByText = new Map<string, string[]>();
let cachedTextBytes = 0;
const textBytes = (text: string, paths: readonly string[]): number =>
  (text.length + paths.reduce((sum, p) => sum + p.length, 0)) * UTF16_BYTES;
const rememberPaths = (text: string, paths: string[]): void => {
  const was = pathsByText.get(text);
  if (was !== undefined) {
    pathsByText.delete(text);
    cachedTextBytes -= textBytes(text, was);
  }
  const bytes = textBytes(text, paths);
  if (bytes > MAX_CACHED_TEXT_BYTES) return;
  pathsByText.set(text, paths);
  cachedTextBytes += bytes;
  for (const [oldest, oldPaths] of pathsByText) {
    if (pathsByText.size <= MAX_CACHED_TEXTS && cachedTextBytes <= MAX_CACHED_TEXT_BYTES) break;
    pathsByText.delete(oldest);
    cachedTextBytes -= textBytes(oldest, oldPaths);
  }
};

/** Test-only: the media-path cache's entries and approximate bytes (counts and sizes only). */
export const mediaPathsDiagnostics = (): { entries: number; bytes: number } => ({
  entries: pathsByText.size,
  bytes: cachedTextBytes,
});

/** Fast pre-check: an inline-code media path requires both a backtick and a known media extension. */
const MAYBE_MEDIA_EXT = new RegExp(`\\.(?:${MEDIA_PATH_EXTENSIONS.join("|")})`, "i");
const EMPTY_PATHS: string[] = [];

/** After a text part: one `agent-media` per inline-code media path that grants. */
export function AgentMediaStrip({ text }: { text: string }) {
  const ctx = useContext(Context);
  const sink = useRef<string[]>([]);
  const [paths, setPaths] = useState<string[]>(EMPTY_PATHS);
  const [plugins] = useState(() => [collectPaths(sink)]);
  const active = ctx !== null && ctx.resolve;
  const mayContainMedia = active && text.includes("`") && MAYBE_MEDIA_EXT.test(text);
  // The host Streamdown (a child) renders first and fills `sink`; effects then read it.
  // Deps `[mayContainMedia, text]`: messages without inline-code media extensions skip the second
  // markdown parse completely.
  const cached = !mayContainMedia ? EMPTY_PATHS : pathsByText.get(text);
  useEffect(() => {
    const next = !mayContainMedia ? EMPTY_PATHS : (cached ?? sink.current);
    if (mayContainMedia && cached === undefined) rememberPaths(text, next);
    setPaths((prev) => (sameList(prev, next) ? prev : next));
    // `cached` follows `text`, so it needs no dep of its own.
  }, [mayContainMedia, text]);
  if (!mayContainMedia) return null;
  return (
    <>
      {cached === undefined && (
        <div hidden>
          <Streamdown key={text.length} mode="static" remarkPlugins={plugins}>
            {text}
          </Streamdown>
        </div>
      )}
      {paths.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-2">
          {paths.map((p) => (
            <StripItem key={p} path={p} />
          ))}
        </div>
      )}
    </>
  );
}
