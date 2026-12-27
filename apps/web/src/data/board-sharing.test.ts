import type { BoardSharing } from "@aftermath/contracts";
import { beforeEach, describe, expect, test, vi } from "vite-plus/test";

/** The server's GetBoardSharing answers, in order. */
let answers: BoardSharing[] = [];
let reads = 0;
/** The next call fails with this error, when set. */
let failNext: unknown = undefined;
vi.mock("@/data/connection", () => ({
  call: async () => {
    if (failNext !== undefined) {
      const error = failNext;
      failNext = undefined;
      return { ok: false, error };
    }
    reads += 1;
    const next = answers.shift();
    return next === undefined ? { ok: false, error: { _tag: "Disconnected" } } : { ok: true, value: next };
  },
  onConnected: () => () => undefined,
}));
vi.mock("@/board/toast-store", () => ({ pushNoticeToast: () => undefined }));

const { boardSharingAccountIs, boardSharingNow, resetBoardSharingForTests, subscribeBoardSharing } = await import("./board-sharing");

const acme = { boardId: "b-1", orgId: "t-1", orgName: "Acme", boardName: "app", remote: "github.com/acme/app", people: 2, members: [] };
const LOCAL: BoardSharing = { mode: "local", board: null, offer: null };
const OFFER: BoardSharing = { mode: "local", board: null, offer: acme };

const settle = () => new Promise((r) => setTimeout(r, 0));
const show = (projectId: string) => subscribeBoardSharing(projectId, () => undefined);

beforeEach(() => {
  resetBoardSharingForTests();
  answers = [];
  reads = 0;
});

describe("board sharing in the renderer", () => {
  test("signing in after a signed-out read reads the project again: the offer shows", async () => {
    boardSharingAccountIs("");
    answers = [LOCAL];
    show("p");
    await settle();
    expect(boardSharingNow("p")).toEqual(LOCAL);

    answers = [OFFER];
    boardSharingAccountIs("ada@acme.test");
    await settle();
    expect(boardSharingNow("p")).toEqual(OFFER);
    expect(reads).toBe(2);
  });

  test("a badge reads once: mounting again asks nothing, a board does", async () => {
    boardSharingAccountIs("ada@acme.test");
    answers = [LOCAL];
    subscribeBoardSharing("p", () => undefined, false)();
    await settle();
    subscribeBoardSharing("p", () => undefined, false)();
    await settle();
    expect(reads).toBe(1);
    // A thread's badge still on screen never keeps an opened board from reading anew.
    subscribeBoardSharing("p", () => undefined, false);
    answers = [OFFER];
    show("p");
    await settle();
    expect(reads).toBe(2);
    expect(boardSharingNow("p")).toEqual(OFFER);
  });

  test("signing out drops the account's offer at once and reads again", async () => {
    boardSharingAccountIs("ada@acme.test");
    answers = [OFFER];
    show("p");
    await settle();
    expect(boardSharingNow("p")).toEqual(OFFER);

    answers = [LOCAL];
    boardSharingAccountIs("");
    expect(boardSharingNow("p")).toBeUndefined();
    await settle();
    expect(boardSharingNow("p")).toEqual(LOCAL);
  });

  test("a board showing the project anew reads it again; the same account again changes nothing", async () => {
    boardSharingAccountIs("ada@acme.test");
    answers = [LOCAL];
    const hide = show("p");
    await settle();
    hide();
    boardSharingAccountIs("ada@acme.test");
    expect(reads).toBe(1);

    answers = [OFFER];
    show("p");
    await settle();
    expect(boardSharingNow("p")).toEqual(OFFER);
    expect(reads).toBe(2);
  });
});

describe("Share board", () => {
  test("why sharing failed, in the dialog's words: the Worker's refusal as it said it", async () => {
    const { shareFailureText, SHARE_FAILED_COPY } = await import("./board-sharing");
    expect(shareFailureText({ _tag: "BoardSharingFailed", reason: "refused", message: "You can't do that in this organization." })).toBe("You can't do that in this organization.");
    expect(shareFailureText({ _tag: "BoardSharingFailed", reason: "no-remote" })).toBe(SHARE_FAILED_COPY["no-remote"]);
    expect(shareFailureText({ _tag: "BoardSharingFailed", reason: "not-signed-in" })).toBe(SHARE_FAILED_COPY["not-signed-in"]);
    expect(shareFailureText({ _tag: "Disconnected" })).toBe(SHARE_FAILED_COPY.other);
  });

  test("a failure after a new organization was made names it, so a retry shares to it", async () => {
    const { shareBoard } = await import("./board-sharing");
    failNext = { _tag: "BoardSharingFailed", reason: "refused", message: "No.", teamId: "t-made-0001" };
    const r = await shareBoard("p-1", { to: { newOrgName: "Initech" }, invites: [], options: { openToOrg: true, agentPickup: "assigned", mergeApprovers: "owner" } });
    expect(r).toEqual({ ok: false, error: "No.", madeTeamId: "t-made-0001" });
  });
});
