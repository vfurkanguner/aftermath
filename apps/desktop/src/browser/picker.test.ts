import type { WebContents } from "electron";
import { expect, test, vi } from "vite-plus/test";

vi.mock("electron", () => ({}));
const { PagePicker } = await import("./picker.js");

const settled = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

test("what a page says is heard though it says twice that it loaded; what a replaced one says is not", async () => {
  const waiters: Array<(e: unknown) => void> = [];
  const wc = {
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
    executeJavaScriptInIsolatedWorld: (_world: number, [{ code }]: [{ code: string }]) => (code.endsWith(".next()") ? new Promise((r) => void waiters.push(r)) : Promise.resolve(undefined)),
  } as unknown as WebContents;
  const told: unknown[] = [];
  const picker = new PagePicker(wc, (e) => void told.push(e));
  picker.select(true, null);
  await settled();
  expect(waiters).toHaveLength(1);

  picker.loaded();
  waiters[0]!({ type: "gone", id: "a", gone: true });
  await settled();
  expect(told).toEqual([{ type: "gone", id: "a", gone: true }]);

  picker.replaced();
  picker.loaded();
  waiters[1]!({ type: "gone", id: "old", gone: true });
  await settled();
  expect(told).toHaveLength(1);
  waiters[2]!({ type: "gone", id: "new", gone: true });
  await settled();
  expect(told.at(-1)).toEqual({ type: "gone", id: "new", gone: true });
});
