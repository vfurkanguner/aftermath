import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newChatMode, ONBOARDING_DEFAULTS, type OnboardingPrefs } from "@aftermath/contracts";
import { Effect, Layer } from "effect";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import { cleanOnboardingPrefs, SettingsService, settingsServiceLayer } from "./settings-service.js";

/*
 * Desktop onboarding (spec 2026-12-11): its progress is one settings section. A first launch has
 * none stored (`new`); what the window writes survives a restart; the e2e default (`done`) applies
 * only while nothing is stored.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "settings-onboarding-"));
  dirs.push(dir);
  return dir;
};

/** Runs `f` against a settings service on `dir`'s database (a fresh boot each call). */
const withSettings = <A>(dir: string, f: (s: typeof SettingsService.Service) => Effect.Effect<A, unknown>, onboardingDefault?: OnboardingPrefs) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const settings = yield* SettingsService;
        return yield* f(settings);
      }).pipe(Effect.provide(settingsServiceLayer(() => "ok", { onboardingDefault }).pipe(Layer.provide(dbLayer(dir))))),
    ),
  );

// `update` awaits the login PATH lookup (bounded at a few seconds).
const UPDATE_MS = 20_000;

test("a first launch has no onboarding stored: new, at Welcome", async () => {
  const onboarding = await withSettings(scratch(), (s) => Effect.succeed(s.get().onboarding));
  expect(onboarding).toEqual(ONBOARDING_DEFAULTS);
});

test(
  "the progress the window writes survives a restart, and wins over the e2e default",
  async () => {
    const dir = scratch();
    // The workspace choice (UI v2 onboarding) is part of the progress and survives with it.
    const written: OnboardingPrefs = { status: "open", step: "project", finished: ["welcome", "workspace"], workspace: "create" };
    const after = await withSettings(dir, (s) => s.update({ onboarding: written }));
    expect(after.onboarding).toEqual(written);
    const reloaded = await withSettings(dir, (s) => Effect.succeed(s.get().onboarding), { status: "done", step: "welcome", finished: [] });
    expect(reloaded).toEqual(written);
  },
  UPDATE_MS,
);

test("the e2e default applies while nothing is stored", async () => {
  const done: OnboardingPrefs = { status: "done", step: "welcome", finished: [] };
  expect(await withSettings(scratch(), (s) => Effect.succeed(s.get().onboarding), done)).toEqual(done);
});

test("finished steps are stored once each, in the steps' order", () => {
  expect(cleanOnboardingPrefs({ status: "open", step: "phone", finished: ["phone", "welcome", "phone"] }).finished).toEqual(["welcome", "phone"]);
});

test("a progress from before the workspace step decodes without a choice", () => {
  expect(cleanOnboardingPrefs({ status: "open", step: "agents", finished: [] })).not.toHaveProperty("workspace");
});

test("the preferences step is stored in the steps' order, before the phone", () => {
  expect(cleanOnboardingPrefs({ status: "open", step: "phone", finished: ["phone", "prefs", "project"] }).finished).toEqual(["project", "prefs", "phone"]);
});

test(
  "Approvals (onboarding's Preferences): new chats' mode is stored, and a sandbox patch without it keeps it",
  async () => {
    const dir = scratch();
    expect(newChatMode((await withSettings(dir, (s) => Effect.succeed(s.get().sandbox))))).toBe("auto");
    const asked = await withSettings(dir, (s) => s.update({ sandbox: { extraWritePaths: [], newChatMode: "ask" } }));
    expect(newChatMode(asked.sandbox)).toBe("ask");
    // A client from before the choice sends the section without it.
    const older = await withSettings(dir, (s) => s.update({ sandbox: { extraWritePaths: [], newChats: "on" } }));
    expect(older.sandbox).toEqual({ extraWritePaths: [], newChats: "on", newChatMode: "ask" });
    const agents = await withSettings(dir, (s) => s.update({ sandbox: { extraWritePaths: [], agentThreads: "off" } }));
    expect(agents.sandbox).toEqual({ extraWritePaths: [], newChats: "on", newChatMode: "ask", agentThreads: "off" });
    // A client from before the agent-thread choice keeps it.
    const kept = await withSettings(dir, (s) => s.update({ sandbox: { extraWritePaths: [] } }));
    expect(kept.sandbox.agentThreads).toBe("off");
    const reloaded = await withSettings(dir, (s) => Effect.succeed(s.get().sandbox));
    expect(newChatMode(reloaded)).toBe("ask");
  },
  UPDATE_MS * 2,
);
