import { describe, expect, test } from "vite-plus/test";
import { isPrivateHost, renderRequestAllowed } from "./render-guard.js";

const PORT = 4321;
const CAP = "c".repeat(43);
const FRAME = `http://127.0.0.1:${PORT}/frame/${CAP}/index.html`;
const sub = (url: string, resourceType = "script", frameUrl: string | undefined = FRAME) => ({ url, resourceType, fromSubframe: true, frameUrl });

describe("isPrivateHost", () => {
  test("this Mac and the private network", () => {
    for (const h of ["localhost", "app.localhost", "printer.local", "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.1.1", "100.100.1.1", "0.0.0.0", "[::1]", "::", "fd12::1", "fe80::1", "::ffff:127.0.0.1"]) {
      expect(isPrivateHost(h), h).toBe(true);
    }
  });
  test("the public internet", () => {
    for (const h of ["cdn.jsdelivr.net", "8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::1111"]) {
      expect(isPrivateHost(h), h).toBe(false);
    }
  });
});

describe("renderRequestAllowed", () => {
  test("the app's own page is never touched", () => {
    expect(renderRequestAllowed({ url: `http://127.0.0.1:${PORT}/rpc`, resourceType: "webSocket", fromSubframe: false, frameUrl: undefined }, PORT)).toBe(true);
  });
  test("a render reaches https and its own files only", () => {
    expect(renderRequestAllowed(sub("https://cdn.tailwindcss.com/"), PORT)).toBe(true);
    expect(renderRequestAllowed(sub(`http://127.0.0.1:${PORT}/frame/${CAP}/style.css`), PORT)).toBe(true);
    expect(renderRequestAllowed(sub(FRAME, "subFrame", "about:blank"), PORT)).toBe(true);
  });
  test("never Aftermath's other routes, another cap, localhost or the LAN", () => {
    expect(renderRequestAllowed(sub(`http://127.0.0.1:${PORT}/files?cap=x`), PORT)).toBe(false);
    expect(renderRequestAllowed(sub(`http://127.0.0.1:${PORT}/frame/${"d".repeat(43)}/a.js`), PORT)).toBe(false);
    expect(renderRequestAllowed(sub("http://localhost:5173/"), PORT)).toBe(false);
    expect(renderRequestAllowed(sub("https://192.168.1.10/"), PORT)).toBe(false);
    expect(renderRequestAllowed(sub("ws://127.0.0.1:9000/"), PORT)).toBe(false);
  });
});

describe("frame-less requests (a worker's, or a frame already gone)", () => {
  const frameless = (url: string) => ({ url, resourceType: "xhr", fromSubframe: false, frameUrl: undefined, frameless: true });
  test("never reach this Mac or the private network", () => {
    expect(renderRequestAllowed(frameless("https://192.168.1.1/admin"), PORT)).toBe(false);
    expect(renderRequestAllowed(frameless("https://localhost:8443/"), PORT)).toBe(false);
    expect(renderRequestAllowed(frameless("http://127.0.0.1:9999/"), PORT)).toBe(false);
  });
  test("the app's own server and the dev renderer stay reachable; the internet too", () => {
    expect(renderRequestAllowed(frameless(`http://127.0.0.1:${PORT}/files?cap=x`), PORT)).toBe(true);
    expect(renderRequestAllowed(frameless(`ws://127.0.0.1:${PORT}/rpc`), PORT)).toBe(true);
    expect(renderRequestAllowed(frameless("http://localhost:5173/src/app.tsx"), PORT, ["http://localhost:5173"])).toBe(true);
    expect(renderRequestAllowed(frameless("https://cdn.jsdelivr.net/x.js"), PORT)).toBe(true);
  });
});
