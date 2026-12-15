import { describe, expect, test, vi } from "vite-plus/test";

vi.mock("@/data/connection", () => ({ call: async () => ({ ok: false, error: { _tag: "Disconnected" } }), onConnected: () => () => undefined }));
vi.mock("@/board/toast-store", () => ({ pushNoticeToast: () => undefined }));

const { shareRequestOf } = await import("./share-board-button");

const options = { openToOrg: false, agentPickup: "any", mergeApprovers: "anyone" } as const;

describe("Share board: what ShareBoard is asked", () => {
  test("an organization by its id; a new one by its name; the options and invites as chosen", () => {
    const invites = [{ email: "kai@acme.test", role: "member" as const }];
    expect(shareRequestOf({ where: { kind: "org", id: "t-1" }, invites, ...options })).toEqual({ to: { teamId: "t-1" }, invites, options });
    expect(shareRequestOf({ where: { kind: "new", name: "Initech" }, invites: [], ...options }).to).toEqual({ newOrgName: "Initech" });
  });

  test("a new organization an earlier, failed share already made is shared to, not made again", () => {
    const made = new Map([["Initech", "t-made-0001"]]);
    expect(shareRequestOf({ where: { kind: "new", name: "Initech" }, invites: [], ...options }, made).to).toEqual({ teamId: "t-made-0001" });
    expect(shareRequestOf({ where: { kind: "new", name: "Other" }, invites: [], ...options }, made).to).toEqual({ newOrgName: "Other" });
  });
});
