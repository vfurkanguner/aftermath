import { parseServerPairLink } from "@aftermath/contracts";
import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";
import type { DirectConfig } from "../machines/direct-config.js";
import type { ServerClaimControl } from "../machines/server-claim.js";
import { type CliRouteDeps, cliPairOfferOf, cliStatusOf } from "./route.js";

const DIRECT: DirectConfig = { host: "0.0.0.0", port: 8443, publicAddress: "box.example.com", publicPort: 443, machineKind: "server", tls: undefined, trustProxy: true };
const NOISE = "B".repeat(43);

const fakeClaim = (owner?: { sub: string; name: string; email: string }) => {
  let n = 0;
  let current: { code: string; until: number } | undefined;
  const claim: ServerClaimControl = {
    owner: Effect.sync(() => owner),
    redeem: () => Effect.succeed(false),
    release: () => Effect.void,
    currentCode: Effect.sync(() => current?.code),
    offer: (fresh) =>
      Effect.sync(() => {
        if (owner !== undefined) return undefined;
        if (fresh || current === undefined) current = { code: `ABCDEFG${String.fromCharCode(65 + n++)}`, until: Date.UTC(2026, 11, 14, 12, 30) };
        return current;
      }),
  };
  return claim;
};

const deps = (over: Partial<CliRouteDeps> = {}): CliRouteDeps => ({
  version: "1.2.3",
  port: () => 4780,
  ready: () => true,
  direct: DIRECT,
  claim: fakeClaim(),
  directHost: () => ({ hostId: "hostab", noisePub: NOISE }),
  ...over,
});

describe("the CLI route", () => {
  it("status names reach and the paired account, and no secret", async () => {
    const status = await Effect.runPromise(cliStatusOf(deps({ claim: fakeClaim({ sub: "acct-1", name: "Ada", email: "ada@example.com" }) })));
    expect(status).toEqual({
      version: "1.2.3",
      ready: true,
      port: 4780,
      direct: { publicAddress: "box.example.com", publicPort: 443, listenPort: 8443, tls: false, trustProxy: true, machineKind: "server" },
      pairedAccount: { name: "Ada", email: "ada@example.com" },
    });
    expect(JSON.stringify(status)).not.toContain("acct-1");
  });

  it("pair answers the current offer as a link the Mac parses; fresh makes a new code", async () => {
    const d = deps();
    const offer = await Effect.runPromise(cliPairOfferOf(d, false));
    expect(offer.state).toBe("offer");
    if (offer.state !== "offer") return;
    expect(offer.code).toBe("ABCD-EFGA");
    expect(offer.expiresAt).toBe("2026-12-14T12:30:00.000Z");
    expect(parseServerPairLink(offer.link)).toMatchObject({ hostId: "hostab", noisePub: NOISE, address: "box.example.com", code: "ABCDEFGA" });
    const again = await Effect.runPromise(cliPairOfferOf(d, false));
    expect(again).toEqual(offer);
    const fresh = await Effect.runPromise(cliPairOfferOf(d, true));
    expect(fresh.state === "offer" && fresh.code).toBe("ABCD-EFGB");
  });

  it("says claimed, starting or no endpoint instead of a link", async () => {
    expect(await Effect.runPromise(cliPairOfferOf(deps({ claim: fakeClaim({ sub: "s", name: "Ada", email: "a@x" }) }), false))).toEqual({
      state: "claimed",
      account: { name: "Ada", email: "a@x" },
    });
    expect((await Effect.runPromise(cliPairOfferOf(deps({ directHost: () => undefined }), false))).state).toBe("starting");
    expect((await Effect.runPromise(cliPairOfferOf(deps({ direct: undefined }), false))).state).toBe("no-endpoint");
    expect((await Effect.runPromise(cliPairOfferOf(deps({ claim: undefined }), false))).state).toBe("no-endpoint");
  });
});
