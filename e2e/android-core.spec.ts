// The Android app's core (`apps/android/core`) against a real computer: it pairs by the QR's link,
// registers its Noise key, lists threads, sends, answers an approval and a question, comes back after the
// app was closed, and is told when it was removed. Its test program (`Phone.kt`) is driven by lines.
//
// How this can fail (written before the code):
// - the two sides show different codes, or the computer shows the phone as another person's;
// - after pairing a connection stays in plain, or the second one registers a new key and is refused;
// - a message is not sent, or its answer does not arrive; an approval or an answer reaches the wrong request;
// - the phone goes on trying after its computer removed it.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { expect, test } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { streamValues } from "./helpers/board";
import { type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { disposeInstances, type Instance, launchInstance, UI_MS } from "./helpers/phase14";
import { accountEnv, remoteHost, signInAccount, turnOn } from "./helpers/phase14-pairing";
import { createThread, rpcValue } from "./helpers/phase9";

const CLASSPATH = "apps/android/core/build/phone-classpath.txt";
test.skip(
  !existsSync(CLASSPATH),
  "the core is not built: (cd apps/android && gradle -PcoreOnly :core:phoneClasspath)",
);

let live: Instance[] = [];
let phone: ChildProcess | undefined;
let issuer: FakeIssuer | undefined;
let browser: CaptureBrowser | undefined;

test.afterEach(async () => {
  phone?.kill("SIGKILL");
  await disposeInstances(live);
  live = [];
  await browser?.close().catch(() => undefined);
  await issuer?.close().catch(() => undefined);
});

/** The test program: a command in, its answer out. */
const startPhone = (): ((line: string) => Promise<string>) => {
  const child = spawn(
    "java",
    ["-cp", readFileSync(CLASSPATH, "utf8").trim(), "co.getaftermath.core.PhoneKt"],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  phone = child;
  const waiting: ((answer: string) => void)[] = [];
  createInterface({ input: child.stdout }).on(
    "line",
    (l) => l.startsWith("> ") && waiting.shift()?.(l.slice(2)),
  );
  return (line) =>
    new Promise((resolve) => {
      waiting.push(resolve);
      child.stdin.write(`${line}\n`);
    });
};

test("android-core-pairs-and-steers", async () => {
  test.setTimeout(120_000);
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  const a = await launchInstance("A", {
    env: { AFTERMATH_TEST_REMOTE_BIND: "127.0.0.1", ...accountEnv(issuer) },
  });
  live.push(a);
  await signInAccount({ issuer, browser }, a, "owner");
  await turnOn(a);

  // Pair.
  await rpcValue(a.page, "OpenPairingWindow", { phone: true });
  const host = await remoteHost(
    a.page,
    (h) => (h.pairing as { phoneUrl?: string } | null)?.phoneUrl !== undefined,
  );
  const ask = startPhone();
  const code = await ask(`pair ${(host.pairing as { phoneUrl: string }).phoneUrl}`);
  expect(code).toMatch(/^\d{6}$/);
  const prompt = a.page.getByTestId("pairing-prompt");
  await expect(prompt.getByTestId("pairing-prompt-device")).toHaveText(
    "E2E Android wants to connect",
    { timeout: UI_MS },
  );
  await expect(prompt.getByTestId("pairing-prompt-code")).toHaveText(
    new RegExp(`^\\s*${code.split("").join("\\s*")}\\s*$`),
  );
  const matched = ask("match");
  await prompt.getByTestId("pairing-prompt-approve").click({ timeout: UI_MS });
  expect(await matched).toBe("owner");
  // Encrypted from the first connection on.
  expect(await ask("link")).toBe("connected true");

  // Threads, a message and its answer.
  type Projects = { projects: { project: { id: string; kind?: string } }[] };
  const [workspace] = (await streamValues(
    a.page,
    "WatchWorkspace",
    {},
    { until: (v) => v.length > 0, ms: UI_MS },
  )) as Projects[];
  const projectId = workspace!.projects.find((p) => p.project.kind !== "general")!.project.id;
  const thread = await createThread(a.page, projectId, "Phone thread", { permissionMode: "ask" });
  await expect
    .poll(() => ask("threads"), { timeout: UI_MS })
    .toContain(`${thread.id}=Phone thread=QUIET`);
  await ask(`open ${thread.id}`);
  expect(await ask(`say ${thread.id} echo from the phone`)).toBe("sent");
  await expect
    .poll(() => ask(`turn ${thread.id}`), { timeout: UI_MS })
    .toBe("COMPLETED~echo from the phone~words You said: echo from the phone");

  // An approval, answered here.
  await ask(`say ${thread.id} write-n1`);
  await expect.poll(() => ask(`turn ${thread.id}`), { timeout: UI_MS }).toMatch(/~ask \S+ \S+/);
  await expect.poll(() => ask("threads"), { timeout: UI_MS }).toContain("=NEEDS_YOU");
  // A message meanwhile waits its turn.
  expect(await ask(`say ${thread.id} echo later`)).toBe("waits");
  const request = /~ask (\S+)/.exec(await ask(`turn ${thread.id}`))![1]!;
  expect(await ask(`decide ${thread.id} ${request} approve`)).toBe("ok");
  await expect
    .poll(() => ask(`turn ${thread.id}`), { timeout: UI_MS })
    .toBe("COMPLETED~echo later~words You said: echo later");
  expect(await ask(`decide ${thread.id} ${request} approve`)).toBe(
    "error That request was already answered.",
  );

  // Questions.
  await ask(`say ${thread.id} phone-question please`);
  await expect
    .poll(() => ask(`turn ${thread.id}`), { timeout: UI_MS })
    .toContain("AskUserQuestion");
  expect(await ask(`answer ${thread.id}`)).toBe("ok");
  await expect
    .poll(() => ask(`turn ${thread.id}`), { timeout: UI_MS })
    .toMatch(/^COMPLETED.*words Thanks, starting now\.$/);

  // The app is opened again, then the computer removes it.
  await ask("again");
  expect(await ask("link")).toBe("connected true");
  await rpcValue(a.page, "RevokeDevice", { deviceId: await ask("device") });
  await expect.poll(() => ask("link"), { timeout: 20_000 }).toBe("Unpaired");
});
