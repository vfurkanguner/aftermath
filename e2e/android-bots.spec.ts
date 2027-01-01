// Bots on the Android app, against a real computer, its screens drawn on the build machine
// (`apps/android/app/src/test/.../BotPhoneTest.kt`). GitHub is a stand-in `gh`, the agent is scripted.
//
// How this can fail (written before the code):
// - the name, the look or the talk about the job does not go on to the next step from the phone;
// - what it asks (a close, a memory, a key) has no card there, or its answer does not reach the computer;
// - a changed row of its panel is not kept, or its conversation also stands among the threads.
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { streamValues } from "./helpers/board";
import { OLD, standInGh } from "./helpers/bot-gh";
import { type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { disposeInstances, type Instance, launchInstance } from "./helpers/phase14";
import { accountEnv, remoteHost, signInAccount, turnOn } from "./helpers/phase14-pairing";
import { rpcValue } from "./helpers/phase9";

test.skip(process.env.ANDROID_HOME === undefined, "needs the Android SDK (ANDROID_HOME)");

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent/bots");
const dirs: string[] = [];
let live: Instance[] = [];
let issuer: FakeIssuer | undefined;
let browser: CaptureBrowser | undefined;
let gradle: ReturnType<typeof spawn> | undefined;

test.afterEach(async () => {
  gradle?.kill();
  await disposeInstances(live);
  live = [];
  await browser?.close().catch(() => undefined);
  await issuer?.close().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("android-makes-and-runs-a-bot", async () => {
  test.setTimeout(400_000);
  const gh = standInGh(dirs);
  gh.set({ auth: true, issues: OLD });
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  const a = await launchInstance("A", {
    env: {
      AFTERMATH_TEST_REMOTE_BIND: "127.0.0.1",
      AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES,
      AFTERMATH_TEST_SCHEDULER_TICK_MS: "500",
      AFTERMATH_TEST_GH_BIN: gh.bin,
      ...accountEnv(issuer),
    },
  });
  live.push(a);
  await signInAccount({ issuer, browser }, a, "owner");
  await turnOn(a);
  await rpcValue(a.page, "OpenPairingWindow", { phone: true });
  const host = await remoteHost(
    a.page,
    (h) => (h.pairing as { phoneUrl?: string } | null)?.phoneUrl !== undefined,
  );
  const env = {
    ...process.env,
    AFTERMATH_TEST_LINK: (host.pairing as { phoneUrl: string }).phoneUrl,
  };
  gradle = spawn(
    process.env.GRADLE ?? "./gradlew",
    ["-q", ":app:testDebugUnitTest", "--rerun", "--tests", "co.getaftermath.app.BotPhoneTest"],
    { cwd: "apps/android", env, stdio: ["ignore", "inherit", "inherit"] },
  );
  const ended = new Promise<number | null>((resolve) => gradle!.once("exit", resolve));
  await a.page.getByTestId("pairing-prompt-approve").click({ timeout: 200_000 });

  // The issue is closed only after the phone's yes; then a new one comes in.
  type Bots = { on: boolean; asks: { code: boolean }; memory: { proposed: boolean }[] }[];
  const bots = async () =>
    ((await streamValues(a.page, "WatchBots", {}, { until: (v) => v.length > 0, ms: 10_000 })) as Bots[]).at(-1)!;
  await Promise.race([
    expect.poll(gh.changes, { timeout: 200_000 }).toMatch(/^issue close 483/m),
    ended.then((code) => expect(code).toBe(0)),
  ]);
  gh.set({ auth: true, issues: [[491, "Paid twice for one order"], ...OLD] });
  expect(await ended).toBe(0);
  const [bot, ...others] = await bots();
  // The second one was deleted from the phone.
  expect(others).toEqual([]);
  expect(bot).toMatchObject({ on: false, asks: { code: false }, memory: [{ proposed: false }] });
});
