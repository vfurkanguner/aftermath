// The Git page against its design (GitSlack.dc.html), on the real built app with a real repository:
// history by several authors, local and remote branches, worktrees, uncommitted changes of every
// kind, and a stand-in `gh` with pull requests and issues. It takes one 1440×900 shot of each tab
// (`GIT_AUDIT_OUT`, else the run's artifacts) so the page can be compared with the design's boards.
//
// How this can fail: a tab does not render its rows on a real repository, or a tab's count is
// missing.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { git, gitEnv } from "./helpers/board";
import { disposeP13, newP13Tracker, setupP13 } from "./helpers/phase13";
import { setContentSize } from "./helpers/phase10";
import { p14 } from "./helpers/phase14";
import { openScmFromSidebar } from "./helpers/scm";

const { screenshot, record, writeReport } = p14;
const tr = newP13Tracker();
const UI_MS = 20_000;
const HOUR = 3_600_000;

const commitAs = (repo: string, who: string, msg: string, hoursAgo: number) => {
  const at = new Date(Date.now() - hoursAgo * HOUR).toISOString();
  const env = { ...gitEnv(), GIT_AUTHOR_NAME: who, GIT_AUTHOR_EMAIL: `${who.toLowerCase()}@example.invalid`, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at };
  execFileSync("git", ["-C", repo, "commit", "-q", "-m", msg], { env });
};

function makeRepo(): string {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-audit-")));
  const bare = join(parent, "remote.git");
  git(parent, "init", "-q", "--bare", "-b", "main", bare);
  const repo = join(parent, "aftermath");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Owner");
  git(repo, "config", "user.email", "owner@example.invalid");
  git(repo, "config", "commit.gpgsign", "false");
  mkdirSync(join(repo, "src/board"), { recursive: true });
  const lane = Array.from({ length: 40 }, (_, i) => `export const line${i} = ${i};`).join("\n");
  writeFileSync(join(repo, "src/board/lane.tsx"), `${lane}\n`);
  writeFileSync(join(repo, "src/board/legacy-drag.ts"), "export const legacy = true;\n");
  writeFileSync(join(repo, "README.md"), "# Aftermath\n");
  git(repo, "add", ".");
  commitAs(repo, "Furkan", "Initial commit", 30);
  const steps: Array<[string, string, number]> = [
    ["Ayse", "Board: parent cards show child progress", 26],
    ["Mert", "Webhook retry backoff caps at five minutes", 22],
    ["Furkan", "Landing: app shots in the onyx theme", 20],
    ["Deniz", "Merge AFT-548: side panel tools open on their tab", 3],
  ];
  for (const [who, msg, h] of steps) {
    writeFileSync(join(repo, "README.md"), `# Aftermath\n${msg}\n`);
    git(repo, "add", ".");
    commitAs(repo, who, msg, h);
  }
  git(repo, "tag", "v0.42.0", "HEAD~2");
  git(repo, "remote", "add", "origin", bare);
  git(repo, "push", "-q", "-u", "origin", "main");
  for (const [b, who, msg, h] of [
    ["aftermath/apply-stored-draft", "Furkan", "Automatic apply uses stored draft", 2],
    ["deniz/side-panel-tabs", "Deniz", "Side panel launcher grid", 5],
    ["mert/webhook-backoff", "Mert", "Cap retries at five minutes", 22],
  ] as const) {
    git(repo, "switch", "-q", "-c", b, "main");
    writeFileSync(join(repo, `${b.replace(/\//g, "-")}.txt`), `${msg}\n`);
    git(repo, "add", ".");
    commitAs(repo, who, msg, h);
    git(repo, "push", "-q", "-u", "origin", b);
  }
  git(repo, "switch", "-q", "-c", "aftermath/lane-drag-filter", "main");
  writeFileSync(join(repo, "src/board/lane-filter.ts"), "export const filter = 1;\n");
  git(repo, "add", ".");
  commitAs(repo, "Claude", "A run waiting for the device lock reports through the bell", 1);
  git(repo, "push", "-q", "-u", "origin", "aftermath/lane-drag-filter");
  writeFileSync(join(repo, "src/board/lane-filter.ts"), "export const filter = 2;\n");
  git(repo, "add", ".");
  commitAs(repo, "Claude", "Lane drags keep the goal filter", 0.2);
  for (const name of ["lane-snap-back", "sandbox-attachments"]) {
    git(repo, "branch", `aftermath/${name}`, "main");
    git(repo, "worktree", "add", "-q", join(parent, `wt-${name}`), `aftermath/${name}`);
  }
  writeFileSync(join(parent, "wt-lane-snap-back", "wip.txt"), "w\n");
  // Uncommitted changes of every kind.
  writeFileSync(join(repo, "src/board/lane.tsx"), `${lane.replace("line3 = 3", "line3 = 33").replace("line20 = 20", "line20 = 2000")}\nexport const extra = 1;\n`);
  writeFileSync(join(repo, "src/board/lane-filter-chip.tsx"), "export const Chip = () => null;\n");
  git(repo, "add", "src/board/lane-filter-chip.tsx");
  unlinkSync(join(repo, "src/board/legacy-drag.ts"));
  mkdirSync(join(repo, "docs/specs"), { recursive: true });
  writeFileSync(join(repo, "docs/specs/2026-12-16-lane-filter.md"), "# Lane filter\n");
  return repo;
}

function ghStandIn(dir: string): string {
  const bin = join(dir, "gh");
  const iso = (h: number) => new Date(Date.now() - h * HOUR).toISOString();
  const pr = (n: number, title: string, head: string, who: string, h: number, extra: string) =>
    `{"number":${n},"url":"https://github.com/o/r/pull/${n}","title":"${title}","state":"OPEN","isDraft":false,"mergeable":"MERGEABLE","headRefName":"${head}","baseRefName":"main","additions":10,"deletions":2,"updatedAt":"${iso(h)}","createdAt":"${iso(h + 1)}","reviewDecision":"REVIEW_REQUIRED","statusCheckRollup":[{"status":"COMPLETED","conclusion":"SUCCESS"}],"author":{"login":"${who}"}${extra}}`;
  const prs = [
    pr(412, "Lane drags keep the goal filter", "aftermath/lane-drag-filter", "furkan", 0.2, ""),
    pr(411, "Org invites expire after seven days", "deniz/invite-expiry", "deniz", 0.7, ',"reviewDecision":"APPROVED"'),
    pr(409, "Automatic apply uses stored draft", "aftermath/apply-stored-draft", "furkan", 2, ',"statusCheckRollup":[{"status":"COMPLETED","conclusion":"FAILURE"}]'),
    pr(405, "Lane drag snap-back", "aftermath/lane-snap-back", "furkan", 3, ',"mergeable":"CONFLICTING","reviewDecision":"CHANGES_REQUESTED"'),
    pr(401, "Side panel launcher grid", "deniz/side-panel-tabs", "deniz", 5, ',"isDraft":true,"statusCheckRollup":[{"status":"IN_PROGRESS"}]'),
  ];
  const issue = (n: number, title: string, who: string, h: number, labels: string[], comments: number) =>
    `{"number":${n},"url":"https://github.com/o/r/issues/${n}","title":"${title}","state":"OPEN","author":{"login":"${who}"},"assignees":[],"labels":[${labels.map((l) => `{"name":"${l}"}`).join(",")}],"updatedAt":"${iso(h)}","createdAt":"${iso(h)}","comments":${comments}}`;
  const issues = [
    issue(421, "Board lanes jump when a card is dropped near the edge", "ayse", 1, ["bug", "board"], 4),
    issue(419, "Approve from the iPhone lock screen without opening the app", "deniz", 3, ["ios", "feature"], 7),
    issue(417, "Settings: show which Mac a worktree lives on", "furkan", 5, ["settings"], 1),
    issue(410, "Usage numbers lag behind the status bar by a minute", "mert", 48, ["bug"], 0),
  ];
  writeFileSync(
    bin,
    `#!/bin/sh
case "$*" in
*"api user"*) echo '{"login":"furkan"}' ;;
*"issue view"*) echo '{"number":421,"url":"https://github.com/o/r/issues/421","title":"Board lanes jump when a card is dropped near the edge","body":"Drop a card near the edge.","state":"OPEN"}' ;;
*"issue list"*"--state open"*) echo '[${issues.join(",")}]' ;;
*"issue list"*) echo '[]' ;;
*"pr list"*"--state open"*) echo '[${prs.join(",")}]' ;;
*"pr list"*) echo '[]' ;;
*"pr view"*) echo '{"number":412,"url":"https://github.com/o/r/pull/412","state":"OPEN","title":"Lane drags keep the goal filter","isDraft":false,"reviewDecision":"REVIEW_REQUIRED","mergeable":"MERGEABLE","mergeStateStatus":"CLEAN","headRefOid":"0","baseRefName":"main"}' ;;
*"pr checks"*) echo '[]' ;;
*) exit 1 ;;
esac
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("git-page-audit", async () => {
  test.setTimeout(180_000);
  const ghDir = mkdtempSync(join(tmpdir(), "aftermath-gh-"));
  const out = process.env.GIT_AUDIT_OUT ?? null;
  if (out !== null) mkdirSync(out, { recursive: true });
  try {
    const e = await setupP13(tr, { AFTERMATH_TEST_GIT_FILE_REMOTE: "on", AFTERMATH_TEST_GH_BIN: ghStandIn(ghDir) }, makeRepo);
    const page = e.page;
    await setContentSize(e.launched.app, page, 1440, 900);
    const shot = async (name: string) => {
      await page.mouse.move(1, 899);
      if (out !== null) await page.screenshot({ path: join(out, `${name}.png`) });
      else await screenshot(page, "git-page-audit", name);
    };
    await openScmFromSidebar(page, e.projectId, UI_MS);
    await expect(page.getByTestId("scm-diff")).toBeVisible({ timeout: UI_MS });
    await shot("changes");

    // The design's actions on the real repository: a row's box stages it, Split, a commit with a
    // summary and a description, the empty state.
    const repo = e.repo;
    const row = (path: string) => page.locator(`[data-testid="scm-row"][data-path="${path}"]`);
    await row("src/board/lane.tsx").getByTestId("scm-row-stage").click();
    await expect(row("src/board/lane.tsx")).toHaveAttribute("data-staged", "all", { timeout: UI_MS });
    expect(git(repo, "diff", "--cached", "--name-only").split("\n")).toContain("src/board/lane.tsx");
    await row("src/board/lane.tsx").getByTestId("scm-row-stage").click();
    await expect(row("src/board/lane.tsx")).toHaveAttribute("data-staged", "none", { timeout: UI_MS });
    await row("src/board/lane.tsx").getByTestId("scm-row-open").click();
    await page.getByTestId("scm-side-by-side").click();
    await shot("changes-split");
    await page.getByTestId("scm-side-by-side").click();
    await page.getByTestId("scm-stage-all").click();
    await expect(page.getByTestId("scm-stage-all")).toHaveAttribute("aria-checked", "true", { timeout: UI_MS });
    await page.getByTestId("scm-message").fill("Lane drags keep the goal filter");
    await page.getByTestId("scm-message").press("Enter");
    await page.getByTestId("scm-message-body").fill("Pass keepFilter through moveCard.");
    await shot("changes-ready");
    await page.getByTestId("scm-commit").click();
    await expect(page.getByTestId("scm-clean")).toBeVisible({ timeout: UI_MS });
    expect(git(repo, "log", "-1", "--format=%s%n%n%b").trim()).toBe("Lane drags keep the goal filter\n\nPass keepFilter through moveCard.");
    await shot("empty");
    // Every tab lists the repository's rows, and its count is the number it lists.
    const tabs: ReadonlyArray<readonly [string, string, number | null]> = [
      ["scm-left-history", "scm-log-row", null],
      ["scm-tab-branches", "git-branch-row", 7],
      ["git-branches-worktrees", "git-worktree-row", 3],
      ["scm-tab-pr", "pull-requests-row", 5],
      ["scm-tab-issues", "git-issue-row", 4],
    ];
    for (const [t, rowId, count] of tabs) {
      await page.getByTestId(t).click({ timeout: UI_MS });
      await expect(page.getByTestId(rowId).first()).toBeVisible({ timeout: UI_MS });
      if (count !== null) {
        await expect(page.getByTestId(rowId)).toHaveCount(count, { timeout: UI_MS });
        // The branch counts are on the Branches tab's own switch, as drawn.
        await expect(page.getByTestId(t === "scm-tab-branches" ? "git-branches-local" : t)).toContainText(String(count));
      }
      await shot(t.split("-").at(-1)!);
    }
  } finally {
    rmSync(ghDir, { recursive: true, force: true });
  }
});
