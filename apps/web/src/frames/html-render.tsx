import { isHtmlPath } from "@aftermath/contracts";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { call } from "@/data/connection";
import { getThreadMeta } from "@/data/store";
import { bridge, openInBrowser } from "@/side/browser/browser-store";
import { canRender, frameSrc, SandboxedFrame } from "./sandboxed-frame";
import { Icon } from "@/components/ui/icon";

/*
 * HTML render (spec 2026-12-07 §1): a code block's Preview or a written file's Render opens the page
 * inline, in a sandboxed frame, with Reload, Open in browser and Close. Nothing renders until the
 * owner asks, and a block only once it has finished streaming.
 */

export type RenderSource = { readonly kind: "block"; readonly html: string } | { readonly kind: "file"; readonly path: string };

const HEIGHTS = [240, 420, 640] as const;
const DEFAULT_HEIGHT = HEIGHTS[1];
const LOADING = "Preparing…";
const UNAVAILABLE: Record<string, string> = {
  "not-found": "The file is not there any more.",
  "outside-roots": "That file is outside this thread's folder.",
  "not-html": "That is not an HTML file.",
  "too-large": "Too large to render here.",
};
const FAILED = "Could not render this.";

type State = { readonly phase: "loading" } | { readonly phase: "ready"; readonly src: string; readonly url: string } | { readonly phase: "failed"; readonly text: string };

const reasonOf = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "reason" in error && typeof error.reason === "string" ? error.reason : undefined;

/** The open render: its frame and controls. */
function RenderCard({ threadId, source, onClose }: { threadId: string; source: RenderSource; onClose: () => void }) {
  const [state, setState] = useState<State>({ phase: "loading" });
  const [height, setHeight] = useState<number>(DEFAULT_HEIGHT);
  const [attempt, setAttempt] = useState(0);
  // Keyed on the content, not the object: a parent re-render must not grant again.
  const kind = source.kind;
  const content = source.kind === "block" ? source.html : source.path;
  const grant = useCallback(() => {
    setState({ phase: "loading" });
    const request =
      kind === "block"
        ? call((c) => c.GrantHtmlBlock({ threadId, html: content }))
        : call((c) => c.GrantHtmlRender({ threadId, path: content }));
    void request.then((r) => {
      if (!r.ok) {
        setState({ phase: "failed", text: UNAVAILABLE[reasonOf(r.error) ?? ""] ?? FAILED });
        return;
      }
      const src = frameSrc(r.value.url);
      setState(src === null ? { phase: "failed", text: FAILED } : { phase: "ready", src, url: src });
    });
  }, [threadId, kind, content]);
  useEffect(grant, [grant]);

  const projectId = getThreadMeta(threadId)?.projectId;
  const nextHeight = HEIGHTS[(HEIGHTS.indexOf(height as (typeof HEIGHTS)[number]) + 1) % HEIGHTS.length] ?? DEFAULT_HEIGHT;
  return (
    <div data-testid="html-render" data-state={state.phase} className="not-prose my-2 overflow-hidden rounded-lg border border-border bg-surface">
      <div className="flex items-center gap-1 border-b border-border px-2 py-1 text-xs text-text-muted">
        <span className="min-w-0 flex-1 truncate">{source.kind === "file" ? source.path : "HTML preview"}</span>
        <Button
          type="button"
          data-testid="html-render-size"
          variant="ghost"
          size="xs"
          onClick={() => setHeight(nextHeight)}
          aria-label={`Height ${nextHeight} px`}
        >
          {height}px
        </Button>
        <Button
          type="button"
          data-testid="html-render-reload"
          variant="ghost"
          size="icon-xs"
          aria-label="Reload"
          onClick={() => {
            // A file is granted again (it may have changed); a block's frame just reloads.
            if (source.kind === "file") grant();
            setAttempt((n) => n + 1);
          }}
        >
          <Icon name="reload" size="auto" />
        </Button>
        {bridge() !== undefined && projectId !== undefined && state.phase === "ready" ? (
          <Button
            type="button"
            data-testid="html-render-open-browser"
            variant="ghost"
            size="icon-xs"
            aria-label="Open in browser"
            title="Open in browser"
            onClick={() => openInBrowser(threadId, projectId, state.url)}
          >
            <Icon name="external" size="auto" />
          </Button>
        ) : null}
        <Button type="button" data-testid="html-render-close" variant="ghost" size="icon-xs" aria-label="Close preview" onClick={onClose}>
          <Icon name="close" size="auto" />
        </Button>
      </div>
      {state.phase === "ready" ? (
        <SandboxedFrame key={`${state.src}#${attempt}`} testId="html-render-frame" src={state.src} title="HTML preview" height={height} />
      ) : (
        <div role={state.phase === "failed" ? "alert" : "status"} className="px-3 py-4 text-xs text-text-muted">
          {state.phase === "loading" ? LOADING : state.text}
        </div>
      )}
    </div>
  );
}

/**
 * A Preview (block) or Render (file) button that opens the render below it. `ready`: false while
 * the block streams or the tool call runs (the button shows disabled). Nothing in a host's window.
 */
export function HtmlRenderToggle({ threadId, source, ready, label }: { threadId: string; source: RenderSource; ready: boolean; label: string }) {
  const [open, setOpen] = useState(false);
  if (!canRender()) return null;
  return (
    <div className="not-prose">
      {open ? null : (
        <Button
          type="button"
          data-testid="html-render-open"
          variant="outline"
          size="xs"
          disabled={!ready}
          onClick={() => setOpen(true)}
          className="my-1"
        >
          <Icon name="preview" size="auto" />
          {label}
        </Button>
      )}
      {open ? <RenderCard threadId={threadId} source={source} onClose={() => setOpen(false)} /> : null}
    </div>
  );
}

/** Tools whose `file_path` names a file they wrote. */
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit"]);

/** The HTML file a finished, successful write tool call wrote; `null` for any other call. */
export const writtenHtmlPath = (part: { name: string; input: unknown; output: string | null; isError: boolean }): string | null => {
  if (!WRITE_TOOLS.has(part.name) || part.output === null || part.isError) return null;
  if (typeof part.input !== "object" || part.input === null) return null;
  const path = (part.input as Record<string, unknown>)["file_path"];
  return typeof path === "string" && isHtmlPath(path) ? path : null;
};

/** Render under a tool row that wrote an `.html`/`.htm` file (nothing for any other row). */
export function HtmlFileRender({ threadId, part }: { threadId: string; part: { name: string; input: unknown; output: string | null; isError: boolean } }) {
  const path = writtenHtmlPath(part);
  if (path === null) return null;
  return <HtmlRenderToggle threadId={threadId} source={{ kind: "file", path }} ready label="Render" />;
}
