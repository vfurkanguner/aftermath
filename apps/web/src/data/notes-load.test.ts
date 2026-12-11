import type { Note } from "@aftermath/contracts";
import { beforeEach, describe, expect, test, vi } from "vite-plus/test";

type Reply = { ok: true; value: unknown } | { ok: false; error: unknown };

/** The server's replies, in order: each `call` takes the next (a promise the test may hold). */
let replies: Array<Promise<Reply>> = [];
vi.mock("@/data/connection", () => ({
  call: async () => {
    const next = replies.shift();
    if (next === undefined) throw new Error("no reply set");
    return next;
  },
}));

const { loadNotes, mergeLoaded, notesNow, updateNote } = await import("./notes");
const { adoptStored, autosaveOf, beginEdit } = await import("@/side/notes/note-drafts");

const note = (id: string, over: Partial<Note> = {}): Note => ({
  id,
  projectId: "p",
  title: id,
  body: "",
  createdMs: 0,
  updatedMs: 0,
  pinned: false,
  archivedMs: null,
  ...over,
});

/** A reply the test settles later. */
const held = () => {
  let settle: (r: Reply) => void = () => undefined;
  const promise = new Promise<Reply>((r) => {
    settle = r;
  });
  return { promise, settle };
};

beforeEach(() => {
  replies = [];
});

describe("mergeLoaded", () => {
  test("a note written while the load ran keeps the written version and stays listed", () => {
    const heldNotes = [note("a", { body: "new", updatedMs: 5 }), note("fresh", { updatedMs: 6 }), note("b", { body: "held" })];
    const loaded = [note("a", { body: "old", updatedMs: 1 }), note("b", { body: "server" }), note("c")];
    const merged = mergeLoaded(heldNotes, loaded, (id) => id === "a" || id === "fresh");
    expect(merged.find((n) => n.id === "a")?.body).toBe("new");
    expect(merged.find((n) => n.id === "b")?.body).toBe("server");
    expect(merged.map((n) => n.id).sort()).toEqual(["a", "b", "c", "fresh"]);
  });
});

describe("loadNotes", () => {
  test("a failed load is retried by the next load", async () => {
    replies = [Promise.resolve({ ok: false, error: new Error("offline") })];
    await loadNotes("retry");
    expect(notesNow("retry").load).toBe("failed");
    replies = [Promise.resolve({ ok: true, value: [note("n1", { projectId: "retry" })] })];
    await loadNotes("retry");
    expect(notesNow("retry")).toMatchObject({ load: "done", notes: [{ id: "n1" }] });
  });

  test("a later load picks up another window's edit", async () => {
    replies = [Promise.resolve({ ok: true, value: [note("n", { projectId: "again", body: "v1" })] })];
    await loadNotes("again");
    replies = [Promise.resolve({ ok: true, value: [note("n", { projectId: "again", body: "v2", updatedMs: 2 })] })];
    await loadNotes("again");
    expect(notesNow("again").notes[0]?.body).toBe("v2");
  });

  test("a save that lands while a load runs is not undone by the load's older list", async () => {
    const list = held();
    replies = [list.promise];
    const loading = loadNotes("race");
    replies = [Promise.resolve({ ok: true, value: note("n", { projectId: "race", body: "saved", updatedMs: 9 }) })];
    expect((await updateNote("n", "n", "saved")).ok).toBe(true);
    list.settle({ ok: true, value: [note("n", { projectId: "race", body: "old", updatedMs: 1 }), note("m", { projectId: "race" })] });
    await loading;
    const notes = notesNow("race").notes;
    expect(notes.find((n) => n.id === "n")?.body).toBe("saved");
    expect(notes.map((n) => n.id).sort()).toEqual(["m", "n"]);
  });
});

describe("Load latest", () => {
  test("a fresh load waits for the one running and reads again (that one may predate the edit)", async () => {
    const early = held();
    replies = [early.promise];
    const tabLoad = loadNotes("fresh");
    replies.push(Promise.resolve({ ok: true, value: [note("n", { projectId: "fresh", body: "from A", updatedMs: 5 })] }));
    const latest = loadNotes("fresh", { fresh: true });
    early.settle({ ok: true, value: [note("n", { projectId: "fresh", body: "old", updatedMs: 1 })] });
    await tabLoad;
    await latest;
    expect(notesNow("fresh").notes[0]?.body).toBe("from A");
    expect(replies).toHaveLength(0);
  });

  test("a plain load joins the one running", async () => {
    const early = held();
    replies = [early.promise];
    const a = loadNotes("join");
    const b = loadNotes("join");
    early.settle({ ok: true, value: [] });
    await Promise.all([a, b]);
    expect(notesNow("join").load).toBe("done");
  });
});

describe("adoptStored", () => {
  test("an open note with nothing unsaved takes a newer stored version; a draft keeps its base", async () => {
    const v1 = note("adopt", { body: "v1", updatedMs: 1 });
    beginEdit(v1);
    expect(adoptStored(v1)).toBe(false);
    expect(adoptStored({ ...v1, body: "v2", updatedMs: 2 })).toBe(true);
    expect(adoptStored({ ...v1, body: "v2", updatedMs: 2 })).toBe(false);
    // An unsaved edit is never replaced.
    autosaveOf("adopt").edit({ title: "adopt", body: "mine" });
    expect(adoptStored({ ...v1, body: "v3", updatedMs: 3 })).toBe(false);
  });
});
