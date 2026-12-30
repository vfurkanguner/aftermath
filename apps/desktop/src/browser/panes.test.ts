import { EventEmitter } from "node:events";
import { afterEach, expect, test, vi } from "vite-plus/test";

/** What each view did, in order. */
const did: string[] = [];

class FakeContents extends EventEmitter {
  url = "";
  constructor(readonly session: { readonly name: string }) {
    super();
  }
  gone = false;
  navigationHistory = {
    getAllEntries: () => (this.url === "" ? [] : [{ url: this.url, title: "", pageState: "typed in the form" }]),
    getActiveIndex: () => 0,
    canGoBack: () => false,
    canGoForward: () => false,
    restore: async ({ entries }: { entries: { url: string }[] }): Promise<void> => {
      did.push(`${this.session.name} restore ${entries[0]!.url}`);
      this.url = entries[0]!.url;
    },
  };
  loadURL = async (url: string): Promise<void> => {
    did.push(`${this.session.name} load ${url}`);
    this.url = url;
    this.emit("did-navigate");
  };
  getURL = (): string => this.url;
  getTitle = (): string => "";
  isLoading = (): boolean => false;
  isDestroyed = (): boolean => this.gone;
  close = (): void => void (this.gone = true);
  setBackgroundThrottling = (): void => undefined;
  setWindowOpenHandler = (): void => undefined;
}
class FakeView {
  webContents: FakeContents;
  constructor(o: { webPreferences: { session: { readonly name: string } } }) {
    this.webContents = new FakeContents(o.webPreferences.session);
  }
  setBounds = (): void => undefined;
  setVisible = (): void => undefined;
}
vi.mock("electron", () => ({ app: { getPath: () => "/tmp" }, session: {}, shell: {}, nativeImage: {}, WebContentsView: FakeView }));
vi.mock("./away-session.js", () => ({ isAwaySession: () => true, wireAway: () => undefined }));
const { BrowserPanes } = await import("./panes.js");

const RECT = { x: 0, y: 0, width: 100, height: 100 };
const settle = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms));
const open: { destroyAll(): void }[] = [];
afterEach(() => {
  for (const p of open.splice(0)) p.destroyAll();
  did.length = 0;
});

const setup = (discardAfterMs?: number) => {
  const at: { machine: string | null } = { machine: "mac" };
  const sessions = new Map<string, { name: string }>();
  const win = Object.assign(new EventEmitter(), { isDestroyed: () => false, contentView: { addChildView: () => undefined, removeChildView: () => undefined } });
  const used: string[] = [];
  const told: { type: string; state?: { url: string; error: string | null } }[] = [];
  const views: FakeContents[] = [];
  win.contentView.addChildView = ((v: FakeView) => void views.push(v.webContents)) as never;
  const panes = new BrowserPanes(win as never, (e) => void told.push(e as never), {
    used: (id) => void used.push(id),
    sessionFor: async () => {
      const { machine } = at;
      if (machine === null) throw new Error("not known");
      if (!sessions.has(machine)) sessions.set(machine, { name: machine });
      return sessions.get(machine) as never;
    },
    ...(discardAfterMs === undefined ? {} : { discardAfterMs, sweepMs: 5 }),
  });
  open.push(panes as never);
  return { at, panes, used, told, views };
};

test("a page that was unloaded comes back with its history, and to another machine with its address only", async () => {
  const { at, panes } = setup(10);
  await panes.navigate("t", "a", "p", "http://localhost:3000/form");
  panes.show("t", "a", "p", RECT);
  await settle();
  panes.hide("t", "a");
  await vi.waitFor(() => expect(panes.state("t", "a")?.discarded).toBe(true));
  panes.show("t", "a", "p", RECT);
  await settle();
  expect(did).toEqual(["mac load http://localhost:3000/form", "mac restore http://localhost:3000/form"]);
  panes.hide("t", "a");
  await vi.waitFor(() => expect(panes.state("t", "a")?.discarded).toBe(true));
  at.machine = "host";
  panes.show("t", "a", "p", RECT);
  await settle();
  expect(did.slice(2)).toEqual(["host load http://localhost:3000/form"]);
});

test("a page still loaded goes to the other machine's session with its address only", async () => {
  const { at, panes } = setup();
  await panes.navigate("t", "a", "p", "http://localhost:3000/form");
  at.machine = "host";
  panes.show("t", "a", "p", RECT);
  await settle();
  expect(did).toEqual(["mac load http://localhost:3000/form", "host load http://localhost:3000/form"]);
});

test("where a page may go is not known: nothing loads, and trying again loads the address typed", async () => {
  const { at, panes, told } = setup();
  at.machine = null;
  expect(await panes.navigate("t", "a", "p", "http://localhost:3000/")).toBe(false);
  expect(did).toEqual([]);
  expect(panes.state("t", "a")).toMatchObject({ url: "http://localhost:3000/", error: expect.stringContaining("Try again") });
  // The window has it too.
  expect(told.at(-1)?.state).toMatchObject({ url: "http://localhost:3000/", error: expect.stringContaining("Try again") });
  at.machine = "host";
  panes.action("t", "a", "reload");
  await settle();
  expect(did).toEqual(["host load http://localhost:3000/"]);
});

test("a touch counts as use of the other machine on its own pages, not on the web's", async () => {
  const { panes, used, views } = setup();
  await panes.navigate("t", "a", "p", "https://example.com/");
  panes.show("t", "a", "p", RECT);
  await settle();
  const wc = views.at(-1)!;
  wc.emit("input-event", {}, { type: "mouseDown" });
  expect(used).toEqual([]);
  await panes.navigate("t", "a", "p", "http://localhost:3000/");
  wc.emit("input-event", {}, { type: "mouseMove" });
  expect(used).toEqual([]);
  wc.emit("input-event", {}, { type: "mouseDown" });
  expect(used).toEqual(["t"]);
});
