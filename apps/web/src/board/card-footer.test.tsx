import type { BoardCard } from "@aftermath/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vite-plus/test";
import { CardFooter } from "./card-footer";
import { agentName, assigneeText, cardRefText, ownerFirstName, ownerNameOf, pullRequestLabel } from "./card-footer-view";

/* Shared board (UI v2, `docs/design/ui-v2/BoardCard.dc.html`): the card's footer. */

vi.mock("@/data/accounts", () => ({
  useAccounts: () => [
    { id: "acc-1", name: "Claude (default)", identity: { name: "Furkan Güner", email: "f@example.com" } },
    { id: "acc-anon", name: "Claude (default)", identity: null },
  ],
}));

const card = (over: Partial<BoardCard> = {}): BoardCard =>
  ({
    id: "c1",
    projectId: "p1",
    column: "in_progress",
    rank: "a",
    title: "Lane drags keep the goal filter",
    agent: "claude",
    model: "opus",
    permissionMode: "auto",
    accountId: "acc-1",
    threadId: null,
    branch: "aftermath/lane-drag-filter",
    badge: null,
    dependsOn: [],
    imageCount: 0,
    createdBy: null,
    ...over,
  }) as BoardCard;

describe("footer text", () => {
  test("the reference: the issue key of a tracker card, else the branch", () => {
    expect(cardRefText({ branch: "aftermath/x" })).toBe("aftermath/x");
    expect(cardRefText({ branch: null })).toBeNull();
    expect(cardRefText({ issueKey: "ENG-412", branch: "aftermath/x" })).toBe("ENG-412");
    expect(cardRefText({ issueKey: "", branch: "aftermath/x" })).toBe("aftermath/x");
  });

  test("the assignee: the agent for its owner, the agent alone, or the person alone", () => {
    expect(assigneeText("claude", "Furkan Güner")).toBe("Claude for Furkan");
    expect(assigneeText("claude", null)).toBe("Claude");
    expect(assigneeText(null, "Ayşe Kaya")).toBe("Ayşe Kaya");
    expect(assigneeText(null, null)).toBe("");
    expect(agentName("codex")).toBe("Codex");
    expect(agentName("other")).toBe("other");
  });

  test("an owner goes by the first word of their name, an email by its local part", () => {
    expect(ownerFirstName("Furkan Güner")).toBe("Furkan");
    expect(ownerFirstName("mert@example.com")).toBe("mert");
    expect(ownerFirstName("Kerem")).toBe("Kerem");
  });

  test("the owner is who is logged in on the account, never the account's own name", () => {
    expect(ownerNameOf({ identity: { name: "Furkan Güner", email: "f@example.com" } })).toBe("Furkan Güner");
    expect(ownerNameOf({ identity: { name: null, email: "mert@example.com" } })).toBe("mert@example.com");
    expect(ownerNameOf({ identity: { name: "  ", email: "" } })).toBeNull();
    expect(ownerNameOf({ identity: null })).toBeNull();
    expect(ownerNameOf(undefined)).toBeNull();
  });

  test("the pull request's label", () => {
    expect(pullRequestLabel(42)).toBe("Pull request #42 open");
  });
});

describe("CardFooter", () => {
  test("an Aftermath card: its mark, its branch, the priority bars and the agent", () => {
    const html = renderToStaticMarkup(<CardFooter card={card()} />);
    expect(html).toContain('data-testid="card-source" data-source="aftermath"');
    expect(html).toContain('data-source-logo="aftermath"');
    expect(html).toContain("aftermath/lane-drag-filter");
    // Medium shows its bars too (the design draws every priority).
    expect(html).toContain('data-testid="card-priority" data-priority="medium"');
    expect(html).toContain('aria-label="Priority: Medium"');
    expect(html).toContain('data-testid="card-agent" data-agent="claude"');
    expect(html).toContain('data-agent-mark="claude"');
    // The owner's avatar over the agent's mark: "Claude for Furkan".
    expect(html).toContain('aria-label="Assigned to Claude for Furkan"');
    expect(html).toContain('data-testid="card-owner"');
    expect(html).toContain(">F</span>");
    expect(html).not.toContain('data-testid="card-pr"');
  });

  test("a Linear card: its logo, its issue key instead of the branch, and its open pull request", () => {
    const html = renderToStaticMarkup(
      <CardFooter card={card({ source: "linear", issueKey: "ENG-412", pullRequest: { number: 7, url: "https://example.com/pr/7" }, priority: "urgent" })} />,
    );
    expect(html).toContain('data-source="linear"');
    expect(html).toContain('data-source-logo="linear"');
    expect(html).toContain("ENG-412");
    expect(html).not.toContain("aftermath/lane-drag-filter");
    expect(html).toContain('data-testid="card-pr" data-number="7"');
    expect(html).toContain('aria-label="Pull request #7 open"');
    expect(html).toContain('data-priority="urgent"');
    expect(html).toContain("text-status-danger");
  });

  test("an aged priority shows the raised level and says why", () => {
    const html = renderToStaticMarkup(<CardFooter card={card({ priority: "low", agedPriority: "medium" })} />);
    expect(html).toContain('data-priority="low"');
    expect(html).toContain('data-aged="medium"');
    expect(html).toContain("Priority: Low (raised to Medium: waiting long in To do)");
  });
});

test("an account the app does not know: the agent alone", () => {
  const html = renderToStaticMarkup(<CardFooter card={card({ accountId: "acc-gone" })} />);
  expect(html).toContain('aria-label="Assigned to Claude"');
  expect(html).not.toContain('data-testid="card-owner"');
});

test("an account with no identity yet: the agent alone, not the account's name", () => {
  const html = renderToStaticMarkup(<CardFooter card={card({ accountId: "acc-anon" })} />);
  expect(html).toContain('aria-label="Assigned to Claude"');
  expect(html).not.toContain("Claude for Claude");
  expect(html).not.toContain('data-testid="card-owner"');
});
