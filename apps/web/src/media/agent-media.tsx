import type { MediaSource } from "@aftermath/contracts";
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { Streamdown } from "streamdown";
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
  return <Context.Provider value={{ threadId, resolve }}>{children}</Context.Provider>;
}

const useAgentPath = (path: string | null) => {
  const ctx = useContext(Context);
  const source: MediaSource | null =
    ctx !== null && ctx.resolve && path !== null
      ? { kind: "path", threadId: ctx.threadId, path }
      : null;
  return { grant: useMediaGrant(source), source };
};

/** An image the renderer will not load: its alt and original src as plain text. */
export function TextOnlyImage({ src, alt }: ComponentProps<"img">) {
  return (
    <span data-testid="media-unavailable" className="text-text-muted">
      {alt ?? ""} {typeof src === "string" ? src : ""}
    </span>
  );
}

/** Streamdown's `components.img`: never an `<img>` with the agent's own `src`. */
export function AgentImage(props: ComponentProps<"img">) {
  const ctx = useContext(Context);
  const raw = typeof props.src === "string" ? props.src : "";
  const path = raw === "" ? null : localMediaPath(raw);
  const { grant, source } = useAgentPath(path);
  // Without a provider nothing can be granted: fail visibly as text.
  if (ctx === null || path === null || grant.state === "unavailable") {
    return <TextOnlyImage {...props} />;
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

/** After a text part: one `agent-media` per inline-code media path that grants. */
export function AgentMediaStrip({ text }: { text: string }) {
  const ctx = useContext(Context);
  const sink = useRef<string[]>([]);
  const [paths, setPaths] = useState<string[]>([]);
  const [plugins] = useState(() => [collectPaths(sink)]);
  const active = ctx !== null && ctx.resolve;
  // The host Streamdown (a child) renders first and fills `sink`; effects then read it.
  useEffect(() => {
    const next = active ? sink.current : [];
    setPaths((prev) => (sameList(prev, next) ? prev : next));
  });
  if (!active) return null;
  return (
    <>
      <div hidden>
        <Streamdown mode="static" remarkPlugins={plugins}>
          {text}
        </Streamdown>
      </div>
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
