import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { Locator, Page } from "@playwright/test";

/*
 * Review-pane helpers. Evidence built from these holds paths, kinds and counts only, never
 * patch text.
 */

export type ReviewRow = { path: string; status: string; kind: string; name: string };

/** What `statText` reads when nothing changed: the header has no Changes button then. */
export const NO_CHANGES = "no changes";

/** The Changes button's counts as shown (`+1 −1`, `~+20000 −0`), without its word; `NO_CHANGES` without the button. */
export const statText = async (panel: Locator): Promise<string> => {
  const stat = panel.getByTestId("chat-diff-stat");
  if ((await stat.count()) === 0) return NO_CHANGES;
  return ((await stat.getByTestId("chat-diff-counts").textContent()) ?? "").replace(/\s+/g, " ").trim();
};

/** Every listed file of the review pane, in order. */
export function reviewFiles(panel: Locator): Promise<ReviewRow[]> {
  return panel.getByTestId("review-file").evaluateAll((els) =>
    els.map((e) => ({
      path: e.getAttribute("data-path") ?? "",
      status: e.getAttribute("data-status") ?? "",
      kind: e.getAttribute("data-kind") ?? "",
      name: e.querySelector('[data-testid="review-file-name"]')?.textContent ?? "",
    })),
  );
}

export type IndexFacts = {
  indexMtimeMs: number | null;
  /** sha256 of `.git/index`'s bytes (null when there is none). */
  indexSha: string | null;
  /** `git status --porcelain -z`, run without optional locks so it never rewrites the index itself. */
  statusZ: string;
  hasLock: boolean;
  objectCount: number;
  /** sha256 over every file under `.git/objects`: its relative path and its bytes. */
  objectsSha: string;
};

const sha256 = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");

function walk(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
}

/** The owner's repo as git keeps it: index bytes, lock, objects. Read-only. */
export function indexFacts(repo: string): IndexFacts {
  const gitDir = join(repo, ".git");
  const index = join(gitDir, "index");
  const objectsDir = join(gitDir, "objects");
  const files: string[] = [];
  walk(objectsDir, files);
  files.sort();
  const digest = createHash("sha256");
  for (const f of files) {
    digest.update(relative(objectsDir, f));
    digest.update("\0");
    digest.update(sha256(readFileSync(f)));
  }
  return {
    indexMtimeMs: existsSync(index) ? statSync(index).mtimeMs : null,
    indexSha: existsSync(index) ? sha256(readFileSync(index)) : null,
    statusZ: execFileSync("git", ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"], {
      cwd: repo,
      // The owner's global config (an LFS filter whose binary may be absent) never applies.
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
    }).toString(),
    hasLock: existsSync(join(gitDir, "index.lock")),
    objectCount: files.length,
    objectsSha: digest.digest("hex"),
  };
}

export type CspProbe = {
  /** CSP violations and Worker constructions seen so far (in-page listener plus Playwright's own events). */
  read: () => Promise<{ violations: number; workers: number; consoleCsp: number }>;
};

/**
 * Counts `securitypolicyviolation` events and `new Worker(...)` calls in the page (installed for
 * later documents and in the current one), plus Playwright's `worker` events and console lines
 * about the Content Security Policy.
 */
export async function cspViolations(page: Page): Promise<CspProbe> {
  const install = (): void => {
    const w = window as unknown as { __csp?: { violations: number; workers: number } };
    if (w.__csp !== undefined) return;
    const state = { violations: 0, workers: 0 };
    w.__csp = state;
    document.addEventListener("securitypolicyviolation", () => {
      state.violations += 1;
    });
    const Original = window.Worker;
    if (typeof Original === "function") {
      const Wrapped = function (this: unknown, ...args: ConstructorParameters<typeof Worker>) {
        state.workers += 1;
        return new Original(...args);
      } as unknown as typeof Worker;
      Wrapped.prototype = Original.prototype;
      window.Worker = Wrapped;
    }
  };
  await page.addInitScript(install);
  await page.evaluate(install);
  let pwWorkers = 0;
  let consoleCsp = 0;
  page.on("worker", () => {
    pwWorkers += 1;
  });
  page.on("console", (m) => {
    if (/Content Security Policy/i.test(m.text())) consoleCsp += 1;
  });
  return {
    read: async () => {
      const inPage = await page.evaluate(
        () => (window as unknown as { __csp?: { violations: number; workers: number } }).__csp ?? { violations: 0, workers: 0 },
      );
      return { violations: inPage.violations, workers: inPage.workers + pwWorkers, consoleCsp };
    },
  };
}
