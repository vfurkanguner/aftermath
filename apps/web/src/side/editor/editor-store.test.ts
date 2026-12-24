import { beforeEach, expect, test, vi } from "vite-plus/test";

/*
 * The Editor store against a fake server: a clean file changed on disk while the owner types,
 * a checkout that disappears under unsaved buffers, and going back to the chat's own checkout.
 */

const ROOT = { kind: "project" } as const;
const WT = { kind: "worktree", path: "/wt/card" } as const;

let targets: { target: unknown; label: string; running: boolean }[] = [];
let current: unknown = WT;
/** EditorReadFile replies, by path: a value, or a promise the test resolves. */
const reads = new Map<string, unknown>();

vi.mock("@/data/connection", () => ({
  onConnected: () => () => undefined,
  call: async (f: (c: unknown) => unknown) => {
    let name = "";
    let payload: { path?: string } = {};
    const client = new Proxy({}, { get: (_t, k) => (p: { path?: string }) => ((name = String(k)), (payload = p), p) });
    f(client);
    if (name === "EditorTargets") return { ok: true, value: { targets, current } };
    if (name === "EditorListDir") return { ok: true, value: { entries: [], truncated: false } };
    if (name === "EditorGitStatus") return { ok: true, value: { entries: [] } };
    if (name === "EditorReadFile") {
      const v = await reads.get(payload.path ?? "");
      return v === undefined ? { ok: false, error: { _tag: "EditorRefused", reason: "not-found", message: "Opening the file: it is not there any more" } } : { ok: true, value: v };
    }
    return { ok: true, value: {} };
  },
}));

const store = await import("./editor-store");
const { EditorState } = await import("@codemirror/state");

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};
const text = (content: string, etag: string) => ({ kind: "text", content, etag, size: content.length });
const docOf = (tabId: string, path: string) => store.editorTabSnapshot(tabId)!.docs.find((d) => d.path === path)!;
const type = (tabId: string, path: string, content: string) => {
  const d = docOf(tabId, path);
  store.updateDocState(tabId, path, d.state!.update({ changes: { from: 0, to: d.state!.doc.length, insert: content } }).state);
};

let n = 0;
const openTab = async () => {
  const tabId = `t${++n}`;
  store.ensureEditorTab(tabId, "p1", "th1");
  await settle();
  return tabId;
};

beforeEach(() => {
  targets = [
    { target: ROOT, label: "Project", running: false },
    { target: WT, label: "Card", running: false },
  ];
  current = WT;
  reads.clear();
  reads.set("a.ts", text("one\n", "e1"));
});

test("a clean file changed on disk while the owner types keeps their text and gets the conflict bar", async () => {
  const tabId = await openTab();
  store.openFile(tabId, "a.ts");
  await settle();
  let land: (v: unknown) => void = () => undefined;
  reads.set("a.ts", new Promise((r) => (land = r)));
  const reload = store.reloadFile(tabId, "a.ts", "Reloaded: changed on disk", true);
  type(tabId, "a.ts", "mine\n");
  land(text("agent\n", "e2"));
  await reload;
  const d = docOf(tabId, "a.ts");
  expect(d.state!.doc.toString()).toBe("mine\n");
  expect(d.dirty).toBe(true);
  expect(d.conflict).toEqual({ etag: "e2" });
  expect(d.notice).toBeNull();
});

test("a plain Reload still takes the disk's text over a dirty buffer", async () => {
  const tabId = await openTab();
  store.openFile(tabId, "a.ts");
  await settle();
  type(tabId, "a.ts", "mine\n");
  reads.set("a.ts", text("agent\n", "e2"));
  await store.reloadFile(tabId, "a.ts", "Reloaded from disk");
  const d = docOf(tabId, "a.ts");
  expect(d.state!.doc.toString()).toBe("agent\n");
  expect(d.dirty).toBe(false);
});

test("a checkout that disappears keeps unsaved buffers open and says so; a clean one moves on", async () => {
  const tabId = await openTab();
  store.setTarget(tabId, ROOT);
  store.openFile(tabId, "a.ts");
  await settle();
  type(tabId, "a.ts", "mine\n");
  // The project checkout vanished from the list (as a merged card's worktree does).
  targets = [{ target: WT, label: "Card", running: false }];
  await store.loadTargets(tabId, false);
  let s = store.editorTabSnapshot(tabId)!;
  expect(s.target).toEqual(ROOT);
  expect(s.docs.map((d) => d.path)).toEqual(["a.ts"]);
  expect(s.loadError).toBe(store.GONE_WITH_UNSAVED);
  // Saved (here: typed back to the disk's text), the next read moves to the chat's checkout.
  type(tabId, "a.ts", "one\n");
  await store.loadTargets(tabId, false);
  s = store.editorTabSnapshot(tabId)!;
  expect(s.target).toEqual(WT);
  expect(s.docs).toEqual([]);
  expect(s.loadError).toBeNull();
});

test("a tab on another checkout goes back to the thread's own unless it holds unsaved files", async () => {
  const tabId = await openTab();
  expect(store.editorTabSnapshot(tabId)!.home).toEqual(WT);
  store.setTarget(tabId, ROOT);
  expect(store.isAtHome(store.editorTabSnapshot(tabId)!)).toBe(false);
  store.openFile(tabId, "a.ts");
  await settle();
  type(tabId, "a.ts", "mine\n");
  expect(store.returnHome(tabId)).toBe(false);
  expect(store.editorTabSnapshot(tabId)!.target).toEqual(ROOT);
  type(tabId, "a.ts", "one\n");
  expect(store.returnHome(tabId)).toBe(true);
  expect(store.editorTabSnapshot(tabId)!.target).toEqual(WT);
  expect(store.isAtHome(store.editorTabSnapshot(tabId)!)).toBe(true);
});

test("updateDocState marks a buffer dirty against its saved text", async () => {
  const tabId = await openTab();
  store.openFile(tabId, "a.ts");
  await settle();
  expect(docOf(tabId, "a.ts").dirty).toBe(false);
  store.updateDocState(tabId, "a.ts", EditorState.create({ doc: "x" }));
  expect(docOf(tabId, "a.ts").dirty).toBe(true);
});

test("a file that is not there calls onMissing and closes its tab; without it, the error shows", async () => {
  const tabId = await openTab();
  const onMissing = vi.fn();
  store.openFile(tabId, "gone.ts", 3, null, onMissing);
  await settle();
  expect(onMissing).toHaveBeenCalledOnce();
  expect(store.editorTabSnapshot(tabId)!.docs).toEqual([]);
  store.openFile(tabId, "gone.ts", 3);
  await settle();
  expect(docOf(tabId, "gone.ts").kind).toBe("error");
});
