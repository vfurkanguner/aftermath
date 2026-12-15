/**
 * Harness 2026-12-15 ("agents report the sandbox blocked something the task needs"): a card's own
 * sandbox cannot build the iPhone app or reach Docker, so the board's E2E command runs those checks
 * outside it (`scripts/board-e2e/outside-checks.mjs`, before the tests). This spec checks what the
 * owner relies on, against the real module and, where the Mac has one, the real Docker:
 * - the two reporting cards' changes call for their checks (the release-identity card's Xcode
 *   project: the simulator build; the own-server CLI card's CLI and smoke script: the Docker smoke);
 * - a smoke stopped by its time limit, holding a container, a volume and an image of its run's own
 *   names, leaves none of them behind;
 * - after this run's own smoke check (it runs before the tests when smoke.sh or the CLI changed; the
 *   board names its runs in `AFTERMATH_E2E_SMOKE_RUNS`), no `aftermath-host:smoke-<run>*` image and
 *   no `aftermath-smoke-<run>*` container or volume of those runs is left.
 * The Docker tests skip themselves when the daemon does not answer (a sandboxed suite, no Docker).
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";
import { repoRoot } from "./helpers/target";

type Check = {
  id: string;
  title: string;
  limitMs: number;
  needs: string;
  command: (scratch: string) => [string, string[]];
  env?: (runId: string) => Record<string, string>;
  cleanup?: (runId: string) => Array<[string, string[]]>;
};
type Outcome = { exit?: number | null; output?: string; timedOut?: boolean; skipped?: string };
type OutsideChecks = {
  OUTSIDE_CHECKS: Check[];
  outsideChecksFor: (paths: string[]) => Array<{ check: Check; because: string[] }>;
  smokeNames: (runId: string) => { IMAGE: string; SMOKE_NAME: string; SMOKE_VOLUME: string };
  runOutsideCheck: (check: Check, opts: { root: string; available?: () => boolean; runId?: string; killGraceMs?: number; drainMs?: number }) => Promise<Outcome>;
  outsideCheckResult: (check: Check, outcome: Outcome) => { status: string; attempts: Array<{ error?: { message: string } }> };
};

const load = async (): Promise<OutsideChecks> =>
  (await import(pathToFileURL(join(repoRoot, "scripts/board-e2e/outside-checks.mjs")).href)) as OutsideChecks;

// In order, on one worker: the stop test's Docker names are gone before the leftovers test looks.
test.describe.configure({ mode: "serial" });

/** The prefix of this spec's own Docker names. */
const OWN_RUN = "e2e-outside-checks";

const docker = (args: string[]) => spawnSync("docker", args, { encoding: "utf8", timeout: 60_000 });
const dockerAnswers = (): boolean => docker(["info", "--format", "{{.ServerVersion}}"]).status === 0;
const lines = (s: string | null | undefined) => String(s ?? "").split("\n").map((l) => l.trim()).filter((l) => l !== "");

/** The smoke's images, containers and volumes now (any run's), less this spec's own. */
function smokeLeftovers(except: string | null = OWN_RUN) {
  const mine = (n: string) => except !== null && n.includes(except);
  return {
    images: lines(docker(["images", "--format", "{{.Repository}}:{{.Tag}}", "aftermath-host"]).stdout).filter((i) => /:smoke-/.test(i) && !mine(i)),
    containers: lines(docker(["ps", "-a", "--filter", "name=aftermath-smoke-", "--format", "{{.Names}}"]).stdout).filter((n) => !mine(n)),
    volumes: lines(docker(["volume", "ls", "--filter", "name=aftermath-smoke-", "--format", "{{.Name}}"]).stdout).filter((n) => !mine(n)),
  };
}

test("outside-checks-the-reporting-cards-changes-get-their-checks", async () => {
  const m = await load();
  const ids = (paths: string[]) => m.outsideChecksFor(paths).map((p) => p.check.id);
  // Release identity: the bundle id in the Xcode project and the app's Info.plist.
  expect(ids(["apps/ios/Aftermath.xcodeproj/project.pbxproj", "apps/desktop/electron-builder.yml"])).toEqual(["ios-simulator-build"]);
  // The own-server CLI card: its CLI, its tests (they run in vp test, never a reason) and the smoke.
  const cli = m.outsideChecksFor(["packages/server/src/cli/main.ts", "packages/server/src/cli/main.test.ts", "infra/cloud-host/smoke.sh", "e2e/own-server-cli.spec.ts"]);
  expect(cli.map((p) => p.check.id)).toEqual(["cloud-host-smoke"]);
  expect(cli[0]?.because).toEqual(["infra/cloud-host/smoke.sh", "packages/server/src/cli/main.ts"]);
  // The smoke script takes the board's per-run names (parallel cards never share an image tag).
  const smoke = readFileSync(join(repoRoot, "infra/cloud-host/smoke.sh"), "utf8");
  expect(smoke).toContain('NAME="${SMOKE_NAME:-aftermath-smoke-$$}"');
  expect(smoke).toContain('VOLUME="${SMOKE_VOLUME:-aftermath-smoke-$$}"');
  expect(smoke).toContain('IMAGE="${IMAGE:-aftermath-host:smoke}"');
  const env = m.OUTSIDE_CHECKS.find((c) => c.id === "cloud-host-smoke")?.env?.("1-a");
  expect(env).toEqual(m.smokeNames("1-a"));
});

test("outside-checks-a-stopped-smoke-leaves-no-container-volume-or-image", async () => {
  test.skip(!dockerAnswers(), "Docker does not answer here (no daemon, or the suite runs in a sandbox)");
  // Any local image stands in for the smoke's build: tagged with the run's name, never pulled.
  const base = lines(docker(["images", "-q"]).stdout)[0];
  test.skip(base === undefined, "no local Docker image to tag (the stand-in never pulls)");
  test.setTimeout(3 * 60_000);
  const m = await load();
  const real = m.OUTSIDE_CHECKS.find((c) => c.id === "cloud-host-smoke");
  expect(real).toBeDefined();
  const runId = `${OWN_RUN}-stop`;
  const names = m.smokeNames(runId);
  // As smoke.sh between its build and its stages: the image tagged, a container and a volume made,
  // then a foreground step that waits out TERM until the limit's SIGKILL.
  const script = [
    "set -eu",
    `docker tag ${base} "$IMAGE"`,
    `docker tag ${base} "$IMAGE-build"`,
    'docker volume create "$SMOKE_VOLUME" >/dev/null',
    // Created, never started: `true` only so an image without a CMD is accepted.
    'docker create --name "$SMOKE_NAME" -v "$SMOKE_VOLUME:/data" "$IMAGE" true >/dev/null',
    'docker create "$IMAGE-build" true >/dev/null',
    "echo staged",
    "trap '' TERM",
    "sleep 600",
  ].join("\n");
  const check: Check = { ...(real as Check), limitMs: 20_000, command: () => ["sh", ["-c", script]] };
  const outcome = await m.runOutsideCheck(check, { root: repoRoot, available: () => true, runId, killGraceMs: 2_000, drainMs: 1_000 });
  expect(outcome.output).toContain("staged");
  expect(outcome.timedOut).toBe(true);
  const result = m.outsideCheckResult(check, outcome);
  expect(result.status).toBe("timed-out");

  const left = smokeLeftovers(null);
  expect(left.images.filter((i) => i.includes(runId)), "the run's image tags").toEqual([]);
  expect(left.containers.filter((n) => n.includes(runId)), "the run's container").toEqual([]);
  expect(left.volumes.filter((n) => n.includes(runId)), "the run's volume").toEqual([]);
  expect(lines(docker(["ps", "-aq", "--filter", `ancestor=${names.IMAGE}-build`]).stdout), "the build image's containers").toEqual([]);
  // The base image itself is untouched: only the run's tags were removed.
  expect(docker(["image", "inspect", base]).status).toBe(0);
});

test("outside-checks-no-smoke-leftovers-after-the-board-check", async () => {
  // The board's run says which smoke runs it made (`AFTERMATH_E2E_SMOKE_RUNS`): only their names
  // count, never another card's smoke in flight or one a manual run left.
  const runs = (process.env.AFTERMATH_E2E_SMOKE_RUNS ?? "").split(",").filter((r) => r !== "");
  test.skip(runs.length === 0, "this run had no smoke check (its change did not call for one)");
  test.skip(!dockerAnswers(), "Docker does not answer here (no daemon, or the suite runs in a sandbox)");
  const all = smokeLeftovers(null);
  const ours = (n: string) => runs.some((r) => n.endsWith(`smoke-${r}`) || n.includes(`smoke-${r}-`));
  expect({
    images: all.images.filter(ours),
    containers: all.containers.filter(ours),
    volumes: all.volumes.filter(ours),
  }).toEqual({ images: [], containers: [], volumes: [] });
});
