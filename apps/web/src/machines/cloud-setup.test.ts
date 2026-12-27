import type { CloudPackage, HostAgentSignIn, Machine } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { type CloudBought, cloudStage } from "./cloud-setup";

const bought: CloudBought = { purchase: "buy-1", size: "standard", url: "https://pay.example", hostId: null, at: 0 };
const pack = { purchase: "buy-1", active: true } as CloudPackage;
const host = (state: NonNullable<Machine["cloud"]>["state"], connected = true) => ({ id: "h", connected, cloud: { state, detail: null, limitsReached: [] } }) as unknown as Machine;
const agents = (signedIn: boolean | null): HostAgentSignIn[] => [
  { agent: "claude", signedIn },
  { agent: "codex", signedIn: false },
];

describe("cloudStage", () => {
  it("goes from the packages to the payment, the start, the agents and ready", () => {
    expect(cloudStage({ bought: null, pack: null, host: null, agents: null })).toBe("pick");
    expect(cloudStage({ bought, pack: null, host: null, agents: null })).toBe("pay");
    expect(cloudStage({ bought, pack, host: null, agents: null })).toBe("start");
    expect(cloudStage({ bought, pack, host: host("waking"), agents: null })).toBe("start");
    expect(cloudStage({ bought, pack, host: host("running", false), agents: null })).toBe("start");
    expect(cloudStage({ bought, pack, host: host("running"), agents: null })).toBe("start");
    expect(cloudStage({ bought, pack, host: host("running"), agents: agents(false) })).toBe("agents");
    expect(cloudStage({ bought, pack, host: host("running"), agents: agents(true) })).toBe("ready");
  });

  it("a package that ended is still to be paid, a host that did not start says so", () => {
    expect(cloudStage({ bought, pack: { ...pack, active: false }, host: host("asleep"), agents: null })).toBe("pay");
    expect(cloudStage({ bought, pack, host: host("failed"), agents: null })).toBe("failed");
    expect(cloudStage({ bought, pack, host: host("wake_failed"), agents: null })).toBe("failed");
  });

  it("where nothing is sold there is no payment", () => {
    expect(cloudStage({ bought: { ...bought, purchase: null, hostId: "h" }, pack: null, host: host("waking"), agents: null })).toBe("start");
  });
});
