import { connect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { Effect, Fiber, Stream } from "effect";
import { expect, test } from "vite-plus/test";
import { type AcceptedPeer, LanTcpAcceptor } from "./acceptor.js";

/** Tailscale spec: the acceptor asks `admit` first; a refused socket is closed before the app sees it. */

const LOOPBACK = "127.0.0.1";

/** Connects, writes `hello`, and resolves with what the server echoed (or "closed" when it hung up first). */
const talk = (port: number): Promise<string> =>
  new Promise((resolve) => {
    const s: Socket = connect({ host: LOOPBACK, port }, () => s.write("hello"));
    let got = "";
    s.on("data", (d) => {
      got += String(d);
      if (got === "hello") {
        s.destroy();
        resolve(got);
      }
    });
    s.on("close", () => resolve(got === "" ? "closed" : got));
    s.on("error", () => undefined);
  });

const withAcceptor = (admit: (peer: AcceptedPeer) => boolean | Promise<boolean>, tap: string | undefined, run: (port: number) => Promise<void>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const acceptor = yield* LanTcpAcceptor({ host: LOOPBACK, port: 0, admit, tap });
        // The app: echoes whatever a connection sends.
        const echo = yield* Stream.runForEach(acceptor.accept, (socket: Duplex) => Effect.sync(() => socket.on("data", (d) => socket.write(d)))).pipe(Effect.forkScoped);
        yield* Effect.promise(() => run(acceptor.port));
        yield* Fiber.interrupt(echo);
      }),
    ),
  );

test("an admitted socket reaches the app, data sent while it was judged included", async () => {
  const seen: AcceptedPeer[] = [];
  await withAcceptor(
    (peer) => {
      seen.push(peer);
      return new Promise((r) => setTimeout(() => r(true), 50));
    },
    undefined,
    async (port) => expect(await talk(port)).toBe("hello"),
  );
  expect(seen).toEqual([{ local: LOOPBACK, remote: LOOPBACK }]);
});

test("a refused socket (false, a rejection, a throw) is closed and never reaches the app", async () => {
  for (const admit of [() => false, () => Promise.resolve(false), () => Promise.reject(new Error("whois down")), (): boolean => { throw new Error("boom"); }]) {
    await withAcceptor(admit, undefined, async (port) => expect(await talk(port)).toBe("closed"));
  }
});

test("the tap relay is behind the gate too", async () => {
  const { mkdtempSync, readFileSync, existsSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const tap = join(mkdtempSync(join(tmpdir(), "admit-tap-")), "tap.jsonl");
  await withAcceptor(() => false, tap, async (port) => expect(await talk(port)).toBe("closed"));
  expect(existsSync(tap) ? readFileSync(tap, "utf8") : "").toBe("");
  await withAcceptor(() => true, tap, async (port) => expect(await talk(port)).toBe("hello"));
  expect(readFileSync(tap, "utf8")).toContain('"dir":"in"');
});
