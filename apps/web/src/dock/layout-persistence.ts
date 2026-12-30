import {
  awayTerminal,
  type DockLayout,
  type DockPanelParams,
  LAYOUT_MAX_BYTES,
  LAYOUT_SAVE_DEBOUNCE_MS,
  LAYOUT_VERSION,
  type Workspace,
} from "@aftermath/contracts";
import type { DockviewApi, IDockviewPanel, SerializedDockview } from "dockview-react";
import { Cause, Effect } from "effect";
import { type CallResult, type ChatClient, call, causeTag, isTransportError, onConnected } from "@/data/connection";
import { localCall, remoteHost } from "@/remote/remote-config";
import { closeUnheldTerminals, listTerminalIds } from "@/terminal/terminal-client";
import {
  ACCOUNT_TERMINAL_COMPONENT,
  BOARD_COMPONENT,
  SCM_COMPONENT,
  PANEL_COMPONENT,
  SETTINGS_COMPONENT,
  TAB_COMPONENT,
  TERMINAL_COMPONENT,
  USAGE_COMPONENT,
  USAGE_PANEL_ID,
  SCHEDULED_COMPONENT,
  FROM_TERMINAL_COMPONENT,
  DOCS_COMPONENT,
  PULL_REQUESTS_COMPONENT,
  SKILLS_COMPONENT,
  PLUGINS_COMPONENT,
  ARTIFACTS_COMPONENT,
  asRestore,
  boardPanelId,
  scmPanelId,
  closeSilently,
  dropEmptyGroups,
  markPruned,
  panelParams,
} from "./dock-store";

/*
 * The saved layout. Never logs the layout itself: only outcomes, tags and counts.
 */

/** `failed`: the saved layout could not be read (after one retry); the dock starts unsaved. */
export type RestoreOutcome = "restored" | "empty" | "skipped" | "discarded" | "failed";

export interface RestoreResult {
  readonly outcome: RestoreOutcome;
  /**
   * The body of the dock as it now stands when that is exactly what the server holds (an
   * unpruned restore, or an empty dock with nothing saved); otherwise `null`, so the dock
   * counts as unsaved. After a `failed` read it is the dock as it stands, so nothing is saved
   * until the layout changes. Pass it to `startAutosave`.
   */
  readonly persistedBody: string | null;
}

const TOO_LARGE_TAG = "LayoutTooLarge";
/** One oversized-layout warning per session. */
let warnedTooLarge = false;
const utf8 = new TextEncoder();

const errorName = (e: unknown): string => (e instanceof Error ? e.name : "unknown");
const tagName = (e: unknown): string =>
  typeof e === "object" && e !== null && "_tag" in e
    ? String((e as { _tag: unknown })._tag)
    : errorName(e);

/**
 * The envelope for the dock as it is now. dockview's `toJSON()` carries `undefined` fields,
 * which `Schema.Json` refuses; a JSON round trip drops them, as storing it would anyway.
 */
const envelope = (api: DockviewApi): DockLayout => ({
  version: LAYOUT_VERSION,
  dockview: JSON.parse(JSON.stringify(api.toJSON())) as DockLayout["dockview"],
});

/** The JSON string `startAutosave` compares against; pass it as `restoredBody`. */
export const layoutBody = (api: DockviewApi): string => JSON.stringify(envelope(api));

/**
 * A paired host's window keeps its layout on this Mac (keyed by the host id), never on the host: its
 * `GetLayout`/`SaveLayout` go to this Mac's own server with `hostId`. This Mac's own window asks the
 * connection it runs on.
 */
const getLayoutOf = (client: ChatClient): Effect.Effect<DockLayout | null, unknown> => {
  const host = remoteHost();
  if (host === undefined) return client.GetLayout({});
  return Effect.promise(() => localCall((c) => c.GetWindowLayout({}))).pipe(
    Effect.flatMap((r) => (r.ok ? Effect.succeed(r.value) : Effect.fail(r.error))),
  );
};

const saveLayout = (layout: DockLayout): Promise<CallResult<void, unknown>> => {
  const host = remoteHost();
  return host === undefined ? call((client) => client.SaveLayout({ layout })) : localCall((c) => c.SaveWindowLayout({ layout }));
};

/** How many times a `GetLayout` the server answered with an error is asked again. */
const GET_LAYOUT_RETRIES = 1;

type Fetched =
  | {
      readonly ok: true;
      readonly layout: DockLayout | null;
      /** The live PTYs, asked on the connection that answered `GetLayout`. */
      readonly liveTerminals: ReadonlySet<string>;
    }
  | { readonly ok: false; readonly tag: string };

const NO_TERMINALS: ReadonlySet<string> = new Set();

interface Answer {
  readonly layout: DockLayout | null;
  readonly liveTerminals: ReadonlySet<string>;
}

/**
 * The saved layout and the live PTYs, from the first live connection (one connection for
 * both, so a server respawned in between cannot vouch for the last one's terminals). A dropped socket is retried on the next
 * connection; a server error or defect is retried once, then reported as a failure, so the
 * restore always ends and autosave always starts.
 */
const fetchLayout = (): Promise<Fetched> =>
  new Promise((resolve) => {
    let done = false;
    const finish = (fetched: Fetched) =>
      Effect.sync(() => {
        if (done) return;
        done = true;
        resolve(fetched);
        // After this run returns: the registration must not interrupt its own fiber.
        queueMicrotask(() => dispose());
      });
    const dispose = onConnected((client) =>
      getLayoutOf(client).pipe(
        Effect.retry({ times: GET_LAYOUT_RETRIES, while: (e) => !isTransportError(e) }),
        Effect.flatMap((layout): Effect.Effect<Answer, unknown> =>
          layout === null
            ? Effect.succeed({ layout, liveTerminals: NO_TERMINALS })
            : listTerminalIds(client).pipe(
                // An answer that is not the socket failing drops the terminals only, never the
                // layout: no live PTY can be vouched for, so every terminal panel is pruned.
                Effect.catch((e) => {
                  if (isTransportError(e)) return Effect.fail(e);
                  console.warn("[aftermath] terminal list failed:", tagName(e));
                  return Effect.succeed(NO_TERMINALS);
                }),
                Effect.map((liveTerminals) => ({ layout, liveTerminals })),
              ),
        ),
        Effect.matchCauseEffect({
          onSuccess: ({ layout, liveTerminals }) => finish({ ok: true, layout, liveTerminals }),
          onFailure: (cause) =>
            Cause.hasInterruptsOnly(cause) || isTransportError(Cause.squash(cause))
              ? Effect.failCause(cause)
              : finish({ ok: false, tag: causeTag(cause) }),
        }),
      ),
    );
  });

/** The component and tab component each panel kind is drawn with. */
const COMPONENT_OF: Readonly<Record<DockPanelParams["kind"], { component: string; tab: string }>> =
  {
    draft: { component: PANEL_COMPONENT, tab: TAB_COMPONENT },
    thread: { component: PANEL_COMPONENT, tab: TAB_COMPONENT },
    terminal: { component: TERMINAL_COMPONENT, tab: TERMINAL_COMPONENT },
    usage: { component: USAGE_COMPONENT, tab: USAGE_COMPONENT },
    scheduled: { component: SCHEDULED_COMPONENT, tab: SCHEDULED_COMPONENT },
    "from-terminal": { component: FROM_TERMINAL_COMPONENT, tab: FROM_TERMINAL_COMPONENT },
    docs: { component: DOCS_COMPONENT, tab: DOCS_COMPONENT },
    prs: { component: PULL_REQUESTS_COMPONENT, tab: PULL_REQUESTS_COMPONENT },
    skills: { component: SKILLS_COMPONENT, tab: SKILLS_COMPONENT },
    plugins: { component: PLUGINS_COMPONENT, tab: PLUGINS_COMPONENT },
    artifacts: { component: ARTIFACTS_COMPONENT, tab: ARTIFACTS_COMPONENT },
    board: { component: BOARD_COMPONENT, tab: BOARD_COMPONENT },
    scm: { component: SCM_COMPONENT, tab: SCM_COMPONENT },
    settings: { component: SETTINGS_COMPONENT, tab: SETTINGS_COMPONENT },
    "account-terminal": { component: ACCOUNT_TERMINAL_COMPONENT, tab: ACCOUNT_TERMINAL_COMPONENT },
  };

/**
 * A panel this build cannot draw: a component name from another phase's build, or one that
 * does not match its params (`terminal` for terminal params, `usage` for the Usage panel,
 * `chat` for drafts and threads).
 */
const unknownComponent = (panel: IDockviewPanel, kind: DockPanelParams["kind"]): boolean => {
  const { component, tab } = COMPONENT_OF[kind];
  return (
    panel.api.component !== component ||
    (panel.api.tabComponent !== undefined && panel.api.tabComponent !== tab)
  );
};

/**
 * Drops every panel that cannot be shown: an unknown component, params that do not decode, a
 * thread or project not in `workspace`, every second panel on the same thread, and every
 * terminal whose PTY is not in `liveTerminals` (a renderer reload keeps its terminals; an app
 * relaunch or a server respawn drops them all; one of another machine stays, and says so itself when
 * its shell ended). A board panel survives once per existing project.
 * The stateless Usage panel survives, once, under
 * its singleton id; any other usage panel is dropped. Only ever run right after a restore: a thread
 * created a moment ago may not be in the workspace stream yet.
 */
const prune = (
  api: DockviewApi,
  workspace: Workspace,
  liveTerminals: ReadonlySet<string>,
): number => {
  const projectIds = new Set(workspace.projects.map((e) => e.project.id));
  const threadIds = new Set(workspace.projects.flatMap((e) => e.threads.map((t) => t.id)));
  const seenThreads = new Set<string>();
  let seenUsage = false;
  const seenSingletons = new Set<string>();
  const seenBoards = new Set<string>();
  const seenScm = new Set<string>();
  const doomed: IDockviewPanel[] = [];
  /** Terminals whose PTY is dead already: closed without a `CloseTerminal`. */
  const deadTerminals: IDockviewPanel[] = [];
  for (const panel of api.panels) {
    const p = panelParams(panel);
    if (p === null || unknownComponent(panel, p.kind)) {
      doomed.push(panel);
      continue;
    }
    // A board panel survives while its project exists (the project check below); it restores
    // with its `WatchBoard` and nothing else happens. One per project, under its own id.
    if (
      p.kind === "board" &&
      (panel.id !== boardPanelId(p.projectId) || seenBoards.has(p.projectId))
    ) {
      doomed.push(panel);
      continue;
    }
    if (p.kind === "board") seenBoards.add(p.projectId);
    // Git panel: one Source Control panel per project, under its own id.
    if (p.kind === "scm" && (panel.id !== scmPanelId(p.projectId) || seenScm.has(p.projectId))) {
      doomed.push(panel);
      continue;
    }
    if (p.kind === "scm") seenScm.add(p.projectId);
    if (p.kind === "usage") {
      if (panel.id !== USAGE_PANEL_ID || seenUsage) doomed.push(panel);
      else seenUsage = true;
      continue;
    }
    // UI 1: Scheduled, From terminal and (UI v2) Pull requests and Docs are singletons under their kind's id, like Usage.
    if (p.kind === "scheduled" || p.kind === "from-terminal" || p.kind === "prs" || p.kind === "docs" || p.kind === "skills" || p.kind === "plugins" || p.kind === "artifacts") {
      if (panel.id !== p.kind || seenSingletons.has(p.kind)) doomed.push(panel);
      else seenSingletons.add(p.kind);
      continue;
    }
    // Settings is a modal now: a layout saved with the old Settings panel drops it. An account
    // terminal survives a restore either way: with its PTY still live it re-attaches, otherwise it
    // shows "Terminal ended" and offers "Re-open" (its shell cannot outlive an app relaunch).
    if (p.kind === "settings") {
      doomed.push(panel);
      continue;
    }
    if (p.kind === "account-terminal") continue;
    if (p.kind === "terminal" && (p.terminalId === undefined || !(liveTerminals.has(p.terminalId) || awayTerminal(p.terminalId) !== null))) {
      deadTerminals.push(panel);
      continue;
    }
    if (p.kind === "draft" && p.projectId === null) continue;
    if (p.projectId === null || !projectIds.has(p.projectId)) {
      doomed.push(panel);
      continue;
    }
    if (p.kind === "thread") {
      if (!threadIds.has(p.threadId) || seenThreads.has(p.threadId)) {
        doomed.push(panel);
        continue;
      }
      seenThreads.add(p.threadId);
    }
  }
  // Not the owner's closes: "Reopen closed tab" never offers what the restore dropped.
  for (const panel of doomed) {
    markPruned(panel.id);
    panel.api.close();
  }
  for (const panel of deadTerminals) closeSilently(panel);
  dropEmptyGroups(api);
  return doomed.length + deadTerminals.length;
};

/**
 * UI 1: Scheduled, From terminal, Pull requests, Skills and Plugins are the host owner's (their RPCs are owner-only, and the
 * sidebar hides their entries for anyone else). A layout restored in a paired non-owner's window
 * drops them, silently, once the host has said who this caller is.
 */
export const dropOwnerOnlyPanels = (api: DockviewApi): void => {
  const doomed = api.panels.filter((panel) => {
    const kind = panelParams(panel)?.kind;
    return kind === "scheduled" || kind === "from-terminal" || kind === "prs" || kind === "skills" || kind === "plugins" || kind === "artifacts";
  });
  if (doomed.length === 0) return;
  for (const panel of doomed) closeSilently(panel);
  dropEmptyGroups(api);
};

const UNSAVED = (outcome: RestoreOutcome): RestoreResult => ({ outcome, persistedBody: null });

/** `restoreLayout`, plus what the server holds of the resulting dock. */
export const restoreLayoutDetailed = async (
  api: DockviewApi,
  workspace: Workspace,
): Promise<RestoreResult> => {
  const fetched = await fetchLayout();
  if (!fetched.ok) {
    console.warn("[aftermath] layout read failed:", fetched.tag);
    // The server may still hold a good layout. The dock as it stands counts as saved, so
    // neither autosave nor `pagehide` writes anything until the owner changes the layout:
    // a transient read failure never replaces the stored layout with this (empty) dock.
    return { outcome: "failed", persistedBody: layoutBody(api) };
  }
  const layout = fetched.layout;
  if (layout === null) {
    // Panels opened before an empty restore are unsaved.
    return {
      outcome: "empty",
      persistedBody: api.panels.length === 0 ? layoutBody(api) : null,
    };
  }
  // The owner opened something first: the dock is never overwritten.
  if (api.panels.length > 0) return UNSAVED("skipped");
  // No version check here: `GetLayout` decodes the `LAYOUT_VERSION` literal, and the server
  // answers a stored row of another version with `null`.
  // A layout that half-loads and is discarded closes nothing of the owner's (no ⇧⌘T entries):
  // dockview's own revert and the `clear` both run inside the restore guard.
  const failure = asRestore((): { readonly error: unknown } | null => {
    try {
      api.fromJSON(layout.dockview as unknown as SerializedDockview);
      return null;
    } catch (error) {
      api.clear();
      return { error };
    }
  });
  if (failure !== null) {
    console.warn("[aftermath] layout discarded:", errorName(failure.error));
    return UNSAVED("discarded");
  }
  const pruned = prune(api, workspace, fetched.liveTerminals);
  if (pruned > 0) {
    console.info("[aftermath] layout pruned panels:", pruned);
    return UNSAVED("restored");
  }
  return { outcome: "restored", persistedBody: layoutBody(api) };
};

/**
 * `restoreLayoutDetailed`, then (when the dock reflects what the server holds) the sweep of PTYs
 * this new renderer holds nothing of. A failed read is skipped: its dock panels were never restored,
 * so their terminals cannot be told from orphans.
 */
export const restoreLayoutAndSweep = async (
  api: DockviewApi,
  workspace: Workspace,
): Promise<RestoreResult> => {
  const result = await restoreLayoutDetailed(api, workspace);
  // Not awaited: the restore's outcome (and autosave) never waits on the sweep.
  if (result.outcome !== "failed") void closeUnheldTerminals();
  return result;
};

export const restoreLayout = async (
  api: DockviewApi,
  workspace: Workspace,
): Promise<RestoreOutcome> => (await restoreLayoutDetailed(api, workspace)).outcome;

/**
 * Saves the layout, debounced, whenever it changes (`onDidLayoutChange` also fires for panel
 * parameter changes). Start it only after the restore attempt. Returns its disposer.
 */
export const startAutosave = (api: DockviewApi, restoredBody: string | null): (() => void) => {
  let lastSaved = restoredBody;
  let dirty = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let chain: Promise<void> = Promise.resolve();

  const saveNow = async (): Promise<void> => {
    const layout = envelope(api);
    const body = JSON.stringify(layout);
    if (body === lastSaved) {
      dirty = false;
      return;
    }
    if (utf8.encode(body).length > LAYOUT_MAX_BYTES) {
      // The server would refuse it; never re-send a doomed payload on every change.
      if (!warnedTooLarge) {
        warnedTooLarge = true;
        console.warn("[aftermath] layout save skipped:", TOO_LARGE_TAG);
      }
      lastSaved = body;
      dirty = false;
      return;
    }
    const result = await saveLayout(layout);
    if (result.ok) {
      lastSaved = body;
      dirty = false;
    } else if ((result.error as { _tag?: string })._tag === "Disconnected") {
      dirty = true;
    } else {
      console.warn("[aftermath] layout save failed:", (result.error as { _tag?: string })._tag);
    }
  };

  /** Saves run one at a time, each on the layout as it is when it starts. */
  const flush = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    chain = chain.then(saveNow, saveNow);
  };

  const schedule = (): void => {
    if (disposed) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(flush, LAYOUT_SAVE_DEBOUNCE_MS);
  };

  /** Sent at once, not behind an in-flight save: the page may be gone before that answers. */
  const onPageHide = (): void => {
    if (disposed) return;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    void saveNow();
  };

  const layoutSub = api.onDidLayoutChange(schedule);
  const disposeReconnect = onConnected(() =>
    Effect.sync(() => {
      if (dirty && !disposed) flush();
    }),
  );
  window.addEventListener("pagehide", onPageHide);
  // A dock the server does not hold yet (`skipped`, a pruned restore, panels opened during an
  // `empty` restore) is saved without waiting for its next change.
  if (restoredBody === null && api.panels.length > 0) schedule();

  return () => {
    disposed = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    layoutSub.dispose();
    disposeReconnect();
    window.removeEventListener("pagehide", onPageHide);
  };
};
