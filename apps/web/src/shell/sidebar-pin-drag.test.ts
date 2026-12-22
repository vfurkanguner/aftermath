import { expect, test } from "vite-plus/test";
import { carriesThreadDrag, decodeThreadDrag, encodeThreadDrag, pinForDrop, THREAD_DRAG_TYPE } from "./sidebar-pin-drag";

test("a chat dropped on Pinned is pinned, on Chats unpinned", () => {
  expect(pinForDrop({ id: "t1", pinned: false }, "pinned")).toBe(true);
  expect(pinForDrop({ id: "t1", pinned: true }, "chats")).toBe(false);
});

test("a drop back on the section it came from changes nothing", () => {
  expect(pinForDrop({ id: "t1", pinned: true }, "pinned")).toBeNull();
  expect(pinForDrop({ id: "t1", pinned: false }, "chats")).toBeNull();
  expect(pinForDrop(null, "pinned")).toBeNull();
});

test("the drag's payload round-trips, and anything else reads as no chat", () => {
  expect(decodeThreadDrag(encodeThreadDrag({ id: "t1", pinned: true }))).toEqual({ id: "t1", pinned: true });
  expect(decodeThreadDrag("")).toBeNull();
  expect(decodeThreadDrag("not json")).toBeNull();
  expect(decodeThreadDrag(JSON.stringify({ id: 3, pinned: "yes" }))).toBeNull();
});

test("only the sidebar's own chat drag is taken; files and text are not", () => {
  expect(carriesThreadDrag([THREAD_DRAG_TYPE])).toBe(true);
  expect(carriesThreadDrag(["Files"])).toBe(false);
  expect(carriesThreadDrag(["text/plain"])).toBe(false);
});
