import { describe, expect, it, vi } from "vite-plus/test";
import type { DockviewApi } from "dockview-react";
import { installLayoutScrollGuard, isMutatingLayout, registerLayoutScrollParticipant } from "./layout-scroll-guard";

describe("layout-scroll-guard", () => {
  it("brackets dockview layout mutations and notifies registered participants", async () => {
    vi.useFakeTimers();
    let fireWill: (() => void) | undefined;
    let fireDid: (() => void) | undefined;
    const fakeApi = {
      onWillMutateLayout: (cb: () => void) => {
        fireWill = cb;
        return { dispose: vi.fn() };
      },
      onDidMutateLayout: (cb: () => void) => {
        fireDid = cb;
        return { dispose: vi.fn() };
      },
    } as unknown as DockviewApi;

    const events: string[] = [];
    const unregister = registerLayoutScrollParticipant({
      beforeMutate: () => events.push(`before:${isMutatingLayout()}`),
      afterMutate: () => events.push(`after:${isMutatingLayout()}`),
    });
    const dispose = installLayoutScrollGuard(fakeApi);

    expect(isMutatingLayout()).toBe(false);
    fireWill?.();
    expect(isMutatingLayout()).toBe(true);
    fireDid?.();
    expect(events[0]).toBe("before:true");
    expect(events[1]).toBe("after:true");

    vi.advanceTimersByTime(60);
    expect(isMutatingLayout()).toBe(false);

    unregister();
    dispose();
    vi.useRealTimers();
  });
});
