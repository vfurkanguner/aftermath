import type { ComponentProps, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vite-plus/test";
import type { Workspace } from "./share-plan";

// The dialog's portal draws nothing in a static render: its primitives draw in place here.
vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/components/ui/dialog")>();
  return {
    ...real,
    Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? children : null),
    DialogContent: ({ children, showCloseButton: _close, ...props }: ComponentProps<"div"> & { showCloseButton?: boolean }) => <div {...props}>{children}</div>,
    DialogTitle: ({ children }: ComponentProps<"h2">) => <h2>{children}</h2>,
    DialogDescription: ({ children }: ComponentProps<"p">) => <p>{children}</p>,
  };
});

const { ShareBoardDialog, SHARE_COPY } = await import("./share-board-dialog");

/* Share board works for real: signed out it asks to sign in; signed in, Personal is not shared; a shared board reopens saved. */

const ACME: Workspace = { kind: "org", id: "t-acme-000001", name: "Acme", members: 3 };
const onShare = async () => ({ ok: true }) as const;
const render = (props: Partial<ComponentProps<typeof ShareBoardDialog>>) =>
  renderToStaticMarkup(<ShareBoardDialog open onOpenChange={() => undefined} workspaces={[ACME, { kind: "personal" }]} onShare={onShare} {...props} />);

describe("Share board dialog", () => {
  test("signed out: no Share button, it asks to sign in; never says sharing is unavailable", () => {
    const html = render({ signedIn: false, workspaces: [{ kind: "personal" }] });
    expect(html).toContain('data-testid="share-sign-in"');
    expect(html).toContain(SHARE_COPY.signInNote);
    expect(html).not.toContain('data-testid="share-submit"');
    expect(html).not.toContain("aren&#x27;t available");
  });

  test("signed in: the account's organization is picked first and leads to step 2", () => {
    const html = render({});
    expect(html).toContain('data-testid="share-where-org-t-acme-000001"');
    expect(html).toMatch(/data-testid="share-where-org-t-acme-000001"[^>]*aria-checked="true"|aria-checked="true"[^>]*data-testid="share-where-org-t-acme-000001"/);
    expect(html).toContain('data-testid="share-next"');
    expect(html).not.toContain('data-testid="share-sign-in"');
  });

  test("Personal is only you: its Share stays off and says to pick an organization", () => {
    const html = render({ workspaces: [{ kind: "personal" }] });
    expect(html).toContain("Personal is only you");
    expect(html).toMatch(/data-testid="share-submit"[^>]*disabled=""|disabled=""[^>]*data-testid="share-submit"/);
  });

  test("a shared board reopens on its organization and says so", () => {
    const html = render({ initial: { where: { kind: "org", id: ACME.id }, openToOrg: false, agentPickup: "any", mergeApprovers: "anyone" } });
    expect(html).toContain('data-testid="share-shared-note"');
    expect(html).toContain("Shared with Acme");
  });

  test("while the organizations are read: it says so, offers Cancel, and no step yet", () => {
    const html = render({ loading: true });
    expect(html).toContain('data-testid="share-loading"');
    expect(html).toContain(SHARE_COPY.loading);
    expect(html).toContain('data-testid="share-cancel"');
    expect(html).not.toContain('data-testid="share-where"');
    expect(html).not.toContain('data-testid="share-submit"');
  });
});
