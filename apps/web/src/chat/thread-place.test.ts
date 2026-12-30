import type { Machine } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { placeState } from "./thread-place";

const machine = (route: string | null, cloud?: string): Machine => ({ id: "h", route, ...(cloud === undefined ? {} : { cloud: { state: cloud } }) }) as unknown as Machine;

describe("placeState", () => {
  it("says whether the machine a thread works on can be asked for anything now", () => {
    expect(placeState(null, null)).toBe("unknown");
    expect(placeState([], null)).toBe("reaching");
    expect(placeState([], machine("lan"))).toBe("up");
    expect(placeState([], machine(null))).toBe("reaching");
    expect(placeState([], machine("direct", "running"))).toBe("up");
    // The link of a host that just went to sleep may still look open.
    expect(placeState([], machine("direct", "asleep"))).toBe("asleep");
    expect(placeState([], machine(null, "waking"))).toBe("waking");
    expect(placeState([], machine(null, "wake_failed"))).toBe("asleep");
  });
});
