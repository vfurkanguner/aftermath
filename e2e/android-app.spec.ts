// The Android app against a real computer, its screens drawn on the build machine by Robolectric
// (`apps/android/app/src/test/.../PhoneTest.kt`): it pairs, starts a thread, answers its questions, sends a
// message, allows what two other threads wait for (one on its notification), and goes through its tabs.
//
// How this can fail (written before the code):
// - a screen never gets past what it shows first, or a button is not reachable or stays disabled;
// - a question's choice, the person's own words or an Allow does not reach the computer;
// - the thread list misses a thread made on the computer, or its state.
import { spawn } from "node:child_process";
import { expect, test } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { streamValues } from "./helpers/board";
import { type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { disposeInstances, type Instance, launchInstance, UI_MS } from "./helpers/phase14";
import { accountEnv, remoteHost, signInAccount, turnOn } from "./helpers/phase14-pairing";
import { createThread, rpcValue, sendRpc } from "./helpers/phase9";

test.skip(process.env.ANDROID_HOME === undefined, "needs the Android SDK (ANDROID_HOME)");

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
});

test("android-app-pairs-starts-allows-answers", async () => {
  test.setTimeout(300_000);
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  const a = await launchInstance("A", {
    env: { AFTERMATH_TEST_REMOTE_BIND: "127.0.0.1", ...accountEnv(issuer) },
  });
  live.push(a);
  await signInAccount({ issuer, browser }, a, "owner");
  await turnOn(a);
  type Projects = { projects: { project: { id: string; kind?: string } }[] };
  const [workspace] = (await streamValues(
    a.page,
    "WatchWorkspace",
    {},
    { until: (v) => v.length > 0, ms: UI_MS },
  )) as Projects[];
  const project = workspace!.projects.find((p) => p.project.kind !== "general")!.project.id;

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
    ["-q", ":app:testDebugUnitTest", "--rerun", "--tests", "co.getaftermath.app.PhoneTest"],
    { cwd: "apps/android", env, stdio: ["ignore", "inherit", "inherit"] },
  );
  const ended = new Promise<number | null>((resolve) => gradle!.once("exit", resolve));

  await a.page.getByTestId("pairing-prompt-approve").click({ timeout: 200_000 });
  for (const title of ["Asks first", "Asks by notification"]) {
    const asks = await createThread(a.page, project, title, { permissionMode: "ask" });
    await sendRpc(a.page, asks.id, "write-n1");
  }
  expect(await ended).toBe(0);
});
