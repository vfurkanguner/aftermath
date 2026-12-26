import type { Machine, Thread } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { threadPlace } from "./thread-place";

const machine = (id: string, kind: Machine["kind"], connected = true) => ({ id, kind, name: id, connected }) as unknown as Machine;
const mac = machine("me", "this-mac");
const here = {} as Thread;
const movedTo = (hostId: string, name: string) => ({ move: { state: "moved", peer: { hostId, name } } }) as unknown as Thread;

describe("where a thread runs", () => {
  test("this Mac alone, or a machine it never connected to: no icon", () => {
    expect(threadPlace(here, null)).toBeNull();
    expect(threadPlace(here, [mac])).toBeNull();
    expect(threadPlace(here, [mac, machine("other", "mac", false)])).toBeNull();
  });
  test("with a cloud host: a laptop here, a cloud for a thread that went there", () => {
    const machines = [mac, machine("c1", "cloud")];
    expect(threadPlace(here, machines)).toEqual({ icon: "computer", label: "This Mac", here: true });
    expect(threadPlace(movedTo("c1", "atlas"), machines)).toEqual({ icon: "cloud", label: "Aftermath Cloud", here: false });
  });
  test("another machine keeps its own icon and name; one being moved is still here", () => {
    const machines = [mac, machine("s1", "server")];
    expect(threadPlace(movedTo("s1", "vps"), machines)).toEqual({ icon: "server", label: "vps", here: false });
    expect(threadPlace({ move: { state: "moving", peer: { hostId: "s1", name: "vps" } } } as unknown as Thread, machines)?.here).toBe(true);
  });
});
