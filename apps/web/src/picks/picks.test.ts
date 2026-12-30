import { MAX_ATTACHMENTS_PER_MESSAGE } from "@aftermath/contracts";
import { beforeAll, expect, test, vi } from "vite-plus/test";
import type { Picked } from "./picks";

// The side panel draws pages, which is not what is tested here.
vi.mock("@/side/side-layout-store", () => ({ getSideLayout: () => ({}), toggleRight: () => undefined }));
vi.mock("@/side/side-tabs-store", () => ({ activateTab: () => undefined, keyOfTab: () => undefined }));
// The stores behind it read `window` at load: a bare one will do.
let picks: typeof import("./picks");
beforeAll(async () => {
  vi.stubGlobal("window", { addEventListener: () => undefined });
  picks = await import("./picks");
}, 60_000);

const picked = (id: string): Picked => ({ ...picks.picksBack([{ target: { label: id, kind: "area", selector: "" }, page: "", url: "http://localhost:1", html: "", image: 1 }], [{ id: `file-${id}` }])[0]!, id });

test("a picture uploaded before counts against the limit too, and is kept for the next message", async () => {
  const two = await picks.pickedForMessage([picked("a"), picked("b")], MAX_ATTACHMENTS_PER_MESSAGE);
  expect(two.ids).toEqual(["file-a"]);
  expect(two.picks.map((p) => p.image)).toEqual([MAX_ATTACHMENTS_PER_MESSAGE, null]);
  expect(two.held.map((p) => p.attachmentId)).toEqual(["file-a", "file-b"]);
});

test("a picture the server refused is not sent by its old id again", () => {
  picks.putPicksBack("t", [picked("a"), picked("b")]);
  picks.pictureRefused("t", "file-a");
  expect(picks.picksOf("t").map((p) => p.attachmentId)).toEqual([null, "file-b"]);
});
