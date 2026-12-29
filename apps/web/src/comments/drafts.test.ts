import { beforeEach, expect, test, vi } from "vite-plus/test";

const comment = { path: "a.ts", side: "new", start: 3, end: 3, code: "x", text: "Rename" } as const;
const store = new Map<string, string>();
const load = async () => {
  vi.resetModules();
  return import("./drafts");
};

beforeEach(() => {
  store.clear();
  vi.stubGlobal("window", { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) }, addEventListener: () => undefined });
});

test("comments not sent yet outlive a restart; a broken store reads as none", async () => {
  const a = await load();
  a.addDrafts("t1", [comment]);
  const b = await load();
  expect(b.draftsOf("t1")).toMatchObject([comment]);
  expect(b.draftsOf("t2")).toEqual([]);
  store.set("aftermath.lineComments.v1", JSON.stringify({ t1: [{ id: 1 }, null], t3: "x" }));
  expect((await load()).draftsOf("t1")).toEqual([]);
});

test("a failed send gives them back before the ones written meanwhile", async () => {
  const d = await load();
  d.addDrafts("t1", [comment]);
  const taken = d.draftsOf("t1");
  d.clearDrafts("t1");
  d.addDrafts("t1", [{ ...comment, text: "Later" }]);
  d.draftsNotSent("t1", taken);
  expect(d.draftsOf("t1").map((c) => c.text)).toEqual(["Rename", "Later"]);
});

test("starting another comment keeps the one being written; an emptied change leaves the comment as it was", async () => {
  const d = await load();
  d.startWriting("t1", { ...comment, id: null, text: "" });
  d.changeWriting("t1", " Half done ");
  d.startWriting("t1", { ...comment, id: null, start: 9, end: 9, text: "" });
  expect(d.draftsOf("t1").map((c) => c.text)).toEqual(["Half done"]);
  d.startWriting("t1", d.draftsOf("t1")[0]!);
  d.changeWriting("t1", "  ");
  d.saveWriting("t1");
  expect(d.draftsOf("t1").map((c) => c.text)).toEqual(["Half done"]);
  expect(d.writingOf("t1")).toBeNull();
});
