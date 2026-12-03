import { beforeAll, expect, test, vi } from "vite-plus/test";

/** The fold choices of deleted parent chats are dropped from storage. */

const store = new Map<string, string>();
let mod: typeof import("./sidebar-expanded");

beforeAll(async () => {
  store.set(
    "aftermath.sidebar.expanded",
    JSON.stringify({ kept: true, gone: false, alsoGone: true }),
  );
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
    },
  });
  mod = await import("./sidebar-expanded");
});

test("prune drops the choices of parents that no longer exist", () => {
  mod.pruneExpandedChoices(new Set(["kept", "other"]));
  expect(JSON.parse(store.get(mod.KEY_EXPANDED) ?? "null")).toEqual({ kept: true });
});

test("prune with every parent present writes nothing", () => {
  const before = store.get(mod.KEY_EXPANDED);
  store.set(mod.KEY_EXPANDED, "sentinel");
  mod.pruneExpandedChoices(new Set(["kept"]));
  expect(store.get(mod.KEY_EXPANDED)).toBe("sentinel");
  store.set(mod.KEY_EXPANDED, before ?? "");
});

test("a choice made after a prune is kept by the next prune of the same ids", () => {
  mod.setExpandedChoice("other", false);
  mod.pruneExpandedChoices(new Set(["kept", "other"]));
  expect(JSON.parse(store.get(mod.KEY_EXPANDED) ?? "null")).toEqual({ kept: true, other: false });
});
