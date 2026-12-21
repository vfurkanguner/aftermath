import { describe, expect, test } from "vite-plus/test";
import { pickFolderForHost } from "./host-folder-picker";

describe("pickFolderForHost (AFT-635)", () => {
  test("uses local shell pickFolder when not in a remote window", async () => {
    let called = 0;
    const picked = await pickFolderForHost({
      isRemote: () => false,
      localPick: async () => {
        called += 1;
        return "/Users/owner/repo";
      },
    });
    expect(called).toBe(1);
    expect(picked).toBe("/Users/owner/repo");
  });

  test("returns null when local pickFolder cancels", async () => {
    const picked = await pickFolderForHost({
      isRemote: () => false,
      localPick: async () => null,
    });
    expect(picked).toBeNull();
  });

  test("does not call local pickFolder in a remote window", async () => {
    let localCalled = 0;
    const first = pickFolderForHost({
      isRemote: () => true,
      localPick: async () => {
        localCalled += 1;
        return "/local/should-not-be-used";
      },
    });
    // Opening a second remote request cancels the first with null cleanly.
    const second = pickFolderForHost({ isRemote: () => true });
    expect(await first).toBeNull();
    expect(localCalled).toBe(0);
    // Clean up second pending promise.
    void pickFolderForHost({ isRemote: () => true });
    expect(await second).toBeNull();
  });
});
