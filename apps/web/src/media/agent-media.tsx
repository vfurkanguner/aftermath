import { createContext, useContext, type ComponentProps, type ReactNode } from "react";
import { inlineCodeMediaPaths, localMediaPath } from "./detect";
import { useMediaGrant } from "./grants";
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
  return useMediaGrant(
    ctx !== null && ctx.resolve && path !== null
      ? { kind: "path", threadId: ctx.threadId, path }
      : null,
  );
};

/** Streamdown's `components.img`: never an `<img>` with the agent's own `src`. */
export function AgentImage({ src, alt }: ComponentProps<"img">) {
  const raw = typeof src === "string" ? src : "";
  const path = raw === "" ? null : localMediaPath(raw);
  const grant = useAgentPath(path);
  const label = alt ?? "";
  if (path === null || grant.state === "unavailable") {
    return (
      <span data-testid="media-unavailable" className="text-text-muted">
        {label} {raw}
      </span>
    );
  }
  if (grant.state === "loading") return null;
  return (
    <span className="my-1 block">
      <MediaView
        grant={grant.grant}
        src={grant.src}
        alt={label || path}
        testId="agent-media"
        pathAttr={path}
      />
    </span>
  );
}

function StripItem({ path }: { path: string }) {
  const grant = useAgentPath(path);
  if (grant.state !== "ready") return null;
  return (
    <MediaView grant={grant.grant} src={grant.src} alt={path} testId="agent-media" pathAttr={path} />
  );
}

/** After a text part: one `agent-media` per inline-code media path that grants. */
export function AgentMediaStrip({ text }: { text: string }) {
  const ctx = useContext(Context);
  if (ctx === null || !ctx.resolve) return null;
  const paths = inlineCodeMediaPaths(text);
  if (paths.length === 0) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {paths.map((p) => (
        <StripItem key={p} path={p} />
      ))}
    </div>
  );
}
