import { TeamRequestFailed } from "@aftermath/contracts";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { addOrganization, getWorkspaceState, resetWorkspaceStateForTests } from "@/shell/workspace-store";
import { APP_LINK_COPY, appLinkNotice, joinFailureOf, joinLine, openJoinedOrganization } from "./join-link-model";

afterEach(() => resetWorkspaceStateForTests());

const failed = (reason: "not-signed-in" | "refused" | "unavailable", status: number, message = "") => new TeamRequestFailed({ reason, status, message });

describe("aftermath:// links in the page (P8e)", () => {
  it("a join link opens the sheet; any other link only gets a notice", () => {
    expect(appLinkNotice({ kind: "join", token: "l-x.y" })).toBeNull();
    expect(appLinkNotice({ kind: "unsupported" })).toBe(APP_LINK_COPY.unsupported);
    expect(appLinkNotice({ kind: "invalid-join" })).toBe(APP_LINK_COPY.invalid);
  });

  it("failures: sign in first; a forged or expired link is invalid; the rest can be tried again", () => {
    expect(joinFailureOf(failed("not-signed-in", 0))).toEqual({ kind: "sign-in" });
    expect(joinFailureOf(failed("refused", 404, "It no longer exists."))).toEqual({ kind: "invalid", message: APP_LINK_COPY.invalid });
    expect(joinFailureOf(failed("refused", 400, "That isn't an Aftermath invite link."))).toEqual({ kind: "invalid", message: APP_LINK_COPY.invalid });
    const expired = "This invite link expired or was turned off. Ask the organization for a new one.";
    expect(joinFailureOf(failed("refused", 410, expired))).toEqual({ kind: "invalid", message: expired });
    expect(joinFailureOf(failed("refused", 409, "The organization has as many members as it can hold."))).toEqual({
      kind: "failed",
      message: "The organization has as many members as it can hold.",
    });
    expect(joinFailureOf(failed("unavailable", 0))).toEqual({ kind: "failed", message: APP_LINK_COPY.offline });
    expect(joinFailureOf({ _tag: "Disconnected" })).toEqual({ kind: "failed", message: APP_LINK_COPY.disconnected });
    expect(joinFailureOf(undefined)).toEqual({ kind: "failed", message: APP_LINK_COPY.failed });
  });

  it("says the role and the expiry", () => {
    const now = Date.UTC(2026, 11, 18);
    expect(joinLine({ role: "member", expiresAt: now / 1000 + 7 * 86_400 }, now)).toBe("You join as a Member · expires in 7 days");
    expect(joinLine({ role: "viewer", expiresAt: now / 1000 - 1 }, now)).toBe("You join as a Viewer · expired");
  });

  it("after joining, the organization is this Mac's workspace too (made once) and current", () => {
    openJoinedOrganization("t-acme", { name: "Acme" });
    openJoinedOrganization("t-acme", { name: "Acme" });
    const state = getWorkspaceState();
    expect(state.organizations.map((o) => o.id)).toEqual(["t-acme"]);
    expect(state.current).toBe("t-acme");
  });

  it("an organization this Mac already knows is only opened", () => {
    addOrganization("Acme (here)", "t-acme");
    openJoinedOrganization("t-acme", { name: "Acme" });
    expect(getWorkspaceState().organizations).toEqual([{ id: "t-acme", name: "Acme (here)", organization: true }]);
  });
});
