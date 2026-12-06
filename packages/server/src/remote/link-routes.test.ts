import { expect, test } from "vite-plus/test";
import type { RemoteRoute } from "./dialer.js";
import { learnedOf, mergeRoutes, routesOf, routesText } from "./link-manager.js";

/** Tailscale spec: a paired host's routes keep their kind, learned tailnet routes live apart and are dialed last. */

const lan = (address: string, port = 5000): RemoteRoute => ({ kind: "lan", address, port });
const tailnet = (address: string, port = 5000): RemoteRoute => ({ kind: "tailnet", address, port });

test("rows written before Tailscale read as before, the kind derived from the address", () => {
  const read = routesOf(JSON.stringify([{ address: "192.168.1.20", port: 5000 }, { address: "100.90.1.2", port: 5000, untrusted: true }]));
  expect(read.routes).toEqual([lan("192.168.1.20"), tailnet("100.90.1.2")]);
  expect(read.learned).toEqual([]);
  expect([...read.untrusted]).toEqual(["100.90.1.2|5000"]);
});

test("stored and read back: last good addresses with their trust and kind, then the learned routes", () => {
  const routes = [tailnet("100.90.1.2"), lan("192.168.1.20")];
  const learned = [tailnet("100.90.1.2"), tailnet("studio.tail1234.ts.net")];
  const text = routesText(routes, (r) => r.kind === "lan", learned);
  const back = routesOf(text);
  expect(back.routes).toEqual(routes);
  expect(back.learned).toEqual(learned);
  expect([...back.untrusted]).toEqual(["100.90.1.2|5000"]);
  // A pre-Tailscale reader still finds every address and port where it looked.
  expect((JSON.parse(text) as { address: string; port: number }[]).map((r) => `${r.address}:${r.port}`)).toEqual([
    "100.90.1.2:5000",
    "192.168.1.20:5000",
    "100.90.1.2:5000",
    "studio.tail1234.ts.net:5000",
  ]);
  expect(routesOf("not json")).toEqual({ routes: [], learned: [], untrusted: new Set() });
});

test("a GetHostRoutes answer: tailnet routes only, anything malformed dropped", () => {
  expect(
    learnedOf([
      { kind: "tailnet", address: "100.90.1.2", port: 5000 },
      { kind: "tailnet", address: "studio.tail1234.ts.net", port: 5000 },
      { kind: "lan", address: "192.168.1.20", port: 5000 },
      { kind: "tailnet", address: "", port: 5000 },
      { kind: "tailnet", address: "100.90.1.3", port: 0 },
      { kind: "tailnet", address: "100.90.1.4", port: 70000 },
      { kind: "tailnet", address: "100.90.1.5", port: 1.5 },
      { kind: "tailnet", address: "x".repeat(300), port: 5000 },
      "100.90.1.6",
    ]),
  ).toEqual([tailnet("100.90.1.2"), tailnet("studio.tail1234.ts.net")]);
  expect(learnedOf(null)).toEqual([]);
  expect(learnedOf({ routes: [] })).toEqual([]);
});

test("dial order: Bonjour, then the last good addresses, then the learned tailnet routes, each address once", () => {
  const discovered = [lan("192.168.1.20")];
  const routes = [lan("192.168.1.20"), lan("10.0.0.5")];
  const learned = [tailnet("100.90.1.2"), tailnet("studio.tail1234.ts.net"), tailnet("10.0.0.5")];
  expect(mergeRoutes(discovered, routes, learned)).toEqual([lan("192.168.1.20"), lan("10.0.0.5"), tailnet("100.90.1.2"), tailnet("studio.tail1234.ts.net")]);
  // Away from the LAN after a tailnet dial worked: that route leads the last good addresses.
  expect(mergeRoutes([], [tailnet("100.90.1.2"), lan("192.168.1.20")], learned)[0]).toEqual(tailnet("100.90.1.2"));
});
