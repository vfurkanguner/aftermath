import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TeamPolicy } from "@aftermath/contracts";
import { Effect, Exit, Layer } from "effect";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import { SettingsService, settingsServiceLayer } from "./settings-service.js";

/*
 * Cloud 4d: a setting the team locked takes its locked value, cannot be changed by UpdateSettings
 * (`SettingsInvalid` `locked`), and comes back to the stored value once the lock is lifted.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "settings-policy-"));
  dirs.push(dir);
  return dir;
};

const POLICY: TeamPolicy = {
  teamId: "t-lab00000",
  version: 3,
  locked: { "device.claudeUsesDevice": false, "sandbox.newChats": "on" },
  allowedModels: ["claude-sonnet-5-5"],
  minAppVersion: "1.4.0",
};

const withSettings = <A>(dir: string, f: (s: typeof SettingsService.Service) => Effect.Effect<A, unknown>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        return yield* f(yield* SettingsService);
      }).pipe(Effect.provide(settingsServiceLayer(() => "ok").pipe(Layer.provide(dbLayer(dir))))),
    ),
  );

const UPDATE_MS = 20_000;

test(
  "a locked setting shows its locked value and the policy's view; UpdateSettings refuses to change it",
  async () => {
    const dir = scratch();
    await withSettings(dir, (s) =>
      Effect.gen(function* () {
        expect(s.get().device.claudeUsesDevice).toBe(true);
        yield* s.setPolicy(POLICY);
        const locked = s.get();
        expect(locked.device.claudeUsesDevice).toBe(false);
        expect(locked.sandbox.newChats).toBe("on");
        expect(locked.policy).toEqual({ teamId: POLICY.teamId, version: 3, locked: ["device.claudeUsesDevice", "sandbox.newChats"], allowedModels: ["claude-sonnet-5-5"], minAppVersion: "1.4.0" });

        const refused = yield* Effect.exit(s.update({ device: { claudeUsesDevice: true } }));
        expect(Exit.isFailure(refused)).toBe(true);
        expect(JSON.stringify(refused)).toContain('"reason":"locked"');
        expect(JSON.stringify(refused)).toContain("device.claudeUsesDevice");
        expect(s.get().device.claudeUsesDevice).toBe(false);

        // The same section with the locked value goes through; unlocked settings still change.
        const ok = yield* s.update({ device: { claudeUsesDevice: false }, power: { keepAwake: "off" } });
        expect(ok.power.keepAwake).toBe("off");
        expect(ok.device.claudeUsesDevice).toBe(false);

        const sandboxRefused = yield* Effect.exit(s.update({ sandbox: { extraWritePaths: [], newChats: "off" } }));
        expect(Exit.isFailure(sandboxRefused)).toBe(true);
      }),
    );
  },
  UPDATE_MS,
);

test(
  "lifting the lock brings back the stored value",
  async () => {
    const dir = scratch();
    await withSettings(dir, (s) =>
      Effect.gen(function* () {
        yield* s.update({ power: { keepAwake: "always" } });
        yield* s.setPolicy({ ...POLICY, locked: { "power.keepAwake": "off" } });
        expect(s.get().power.keepAwake).toBe("off");
        yield* s.setPolicy(null);
        expect(s.get().power.keepAwake).toBe("always");
        expect(s.get().policy).toBeUndefined();
      }),
    );
  },
  UPDATE_MS,
);
