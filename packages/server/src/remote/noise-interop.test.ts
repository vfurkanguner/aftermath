import { spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vite-plus/test";
import { type NoiseInteropHost, startNoiseInteropHost } from "../test-support/noise-interop-host.js";
import { x25519FromPrivate } from "./noise.js";
import { initiate, noisePrologue } from "./noise-duplex.js";

/*
 * Swift ↔ host Noise interop (iPhone Noise IK follow-up): the interop host runs the host's real
 * responder; Node's own initiator checks it here on every run, and with `AFTERMATH_SWIFT_INTEROP=1`
 * (on a Mac with Swift) AftermathKit's `NoiseInteropTests` runs against the same host, so the
 * framing, rekey cadence, type byte and the HTTP/WS parsers meet Node's for real:
 *
 *   cd packages/server && AFTERMATH_SWIFT_INTEROP=1 npx vp test run src/remote/noise-interop.test.ts
 */

let host: NoiseInteropHost | undefined;
afterEach(async () => {
  await host?.close();
  host = undefined;
});

const dial = (port: number) =>
  new Promise<Socket>((resolve, reject) => {
    const s = connect({ port, host: "127.0.0.1" }, () => resolve(s));
    s.once("error", reject);
  });

test("the interop host answers a Noise initiator holding the phone's static", async () => {
  host = await startNoiseInteropHost();
  const secure = await initiate(await dial(host.port), {
    prologue: noisePrologue(host.hostId),
    s: x25519FromPrivate(host.phonePrivate),
    rs: host.hostStatic,
    timeoutMs: 2000,
  });
  const body = await new Promise<string>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: host!.port, path: "/hello?n=5", createConnection: (() => secure) as never }, (res) => {
      let t = "";
      res.on("data", (c: Buffer) => (t += c.toString()));
      res.on("end", () => resolve(t));
    });
    req.once("error", reject);
    req.end();
  });
  expect(body).toBe("xxxxx");
  expect(host.spec.split(",")).toEqual([String(host.port), host.hostStatic.toString("hex"), host.hostId, host.phonePrivate.toString("hex")]);
});

test.skipIf(process.env.AFTERMATH_SWIFT_INTEROP !== "1")(
  "AftermathKit's NoiseInteropTests passes against the host's Noise",
  async () => {
    host = await startNoiseInteropHost();
    const kit = fileURLToPath(new URL("../../../../apps/ios/AftermathKit", import.meta.url));
    // The sandbox flags let it run in a sandboxed card worktree as well as on the owner's Mac.
    const args = ["test", "--disable-sandbox", "--scratch-path", join(tmpdir(), "aftermathkit-interop"), "-Xswiftc", "-disable-sandbox", "--filter", "NoiseInteropTests"];
    // Async: the host answers from this same event loop while Swift runs.
    const { code, out } = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn("swift", args, { cwd: kit, env: { ...process.env, AFTERMATH_NOISE_INTEROP: host!.spec }, timeout: 540_000 });
      let out = "";
      child.stdout.on("data", (c: Buffer) => (out += c.toString()));
      child.stderr.on("data", (c: Buffer) => (out += c.toString()));
      child.once("error", (e) => resolve({ code: -1, out: `${out}\n${e.message}` }));
      child.once("close", (code) => resolve({ code, out }));
    });
    expect(out, out).toMatch(/Executed 1 test, with 0 failures/);
    expect(out).not.toMatch(/skipped/i);
    expect(code, out).toBe(0);
  },
  600_000,
);
