import { EventEmitter } from "node:events";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { AppLinkInbox, appLinkAction, appLinkEvent, FOCUS_LINK, handleAppLink, installAppLinks, linkInArgv, type LinkSource } from "./app-link.js";
import type { AppLinkEvent } from "./ipc.js";

/*
 * `aftermath://` links: the auth Worker's /done page opens `aftermath://signed-in`, which only brings
 * the window to the front; its /join page opens `aftermath://join/<token>`, whose token (and only it)
 * goes to the page, which asks before joining. Any page can open a link, so every other one is
 * dropped with a notice, and nothing that is not an `aftermath:` link is acted on at all.
 */

const TOKEN = "l-abcdEFGH_123.0123456789abcdef-_XY";

afterEach(() => vi.restoreAllMocks());

test("the sign-in's link focuses the window", () => {
  expect(FOCUS_LINK).toBe("aftermath://signed-in");
  expect(appLinkAction("aftermath://signed-in")).toEqual({ kind: "focus" });
  expect(appLinkAction("aftermath://signed-in/")).toEqual({ kind: "focus" });
  expect(appLinkAction("AFTERMATH://signed-in")).toEqual({ kind: "focus" });
});

test("an invite link hands over its token, its shape checked", () => {
  expect(appLinkAction(`aftermath://join/${TOKEN}`)).toEqual({ kind: "join", token: TOKEN });
  expect(appLinkAction(`aftermath://join/${TOKEN}/`)).toEqual({ kind: "join", token: TOKEN });
  expect(appLinkAction(`AFTERMATH://JOIN/${TOKEN}`)).toEqual({ kind: "join", token: TOKEN });
  for (const bad of [
    "aftermath://join/",
    "aftermath://join",
    "aftermath://join/not-a-token",
    "aftermath://join/l-short.0123456789abcdef",
    `aftermath://join/${TOKEN}/extra`,
    `aftermath://join/x/${TOKEN}`,
    `aftermath://join/${TOKEN}%2F`,
    `aftermath://join/${TOKEN.replace(".", "%2E")}`,
    `aftermath://join/l-abcdEFGH_123.${"a".repeat(65)}`,
    `aftermath://join/<script>`,
  ]) {
    expect(appLinkAction(bad).kind, bad).toBe("invalid-join");
  }
});

test("a query, a fragment, a user or a port makes any link unsupported", () => {
  for (const link of [
    `aftermath://join/${TOKEN}?auto=1`,
    `aftermath://join/${TOKEN}?`,
    `aftermath://join/${TOKEN}#join`,
    `aftermath://user:pw@join/${TOKEN}`,
    `aftermath://join:1234/${TOKEN}`,
    "aftermath://signed-in?token=abc",
    "aftermath://signed-in#code=abc",
    "aftermath://user:pw@signed-in",
    "aftermath://signed-in:1234",
  ]) {
    expect(appLinkAction(link).kind, link).toBe("unsupported");
  }
});

test("any other aftermath: path is unsupported; anything else is ignored", () => {
  for (const link of ["aftermath://signed-in/extra", "aftermath://pair?v=2&h=x", "aftermath://server?h=x", "aftermath://auth/callback?code=x", "aftermath://", "aftermath:signed-in", `aftermath://${"x".repeat(300)}`]) {
    expect(appLinkAction(link).kind, link).toBe("unsupported");
  }
  for (const link of ["https://signed-in", `https://auth.getaftermath.co/join/${TOKEN}`, "not a url", "", "javascript:alert(1)"]) {
    expect(appLinkAction(link).kind, link).toBe("ignore");
  }
});

test("the page's event carries the token only for a join, and nothing for focus or ignore", () => {
  expect(appLinkEvent({ kind: "join", token: TOKEN })).toEqual({ kind: "join", token: TOKEN });
  expect(appLinkEvent({ kind: "invalid-join" })).toEqual({ kind: "invalid-join" });
  expect(appLinkEvent({ kind: "unsupported" })).toEqual({ kind: "unsupported" });
  expect(appLinkEvent({ kind: "focus" })).toBeNull();
  expect(appLinkEvent({ kind: "ignore" })).toBeNull();
});

test("Windows and Linux: the link in a launch's argv", () => {
  expect(linkInArgv(["/path/Aftermath.exe", "--flag", `aftermath://join/${TOKEN}`])).toBe(`aftermath://join/${TOKEN}`);
  expect(linkInArgv(["/path/Aftermath.exe", "--flag"])).toBeNull();
  expect(linkInArgv([])).toBeNull();
});

test("the inbox keeps the newest link until the page takes it, once", () => {
  const inbox = new AppLinkInbox();
  expect(inbox.take()).toBeNull();
  inbox.put({ kind: "unsupported" });
  inbox.put({ kind: "join", token: TOKEN });
  expect(inbox.take()).toEqual({ kind: "join", token: TOKEN });
  expect(inbox.take()).toBeNull();
});

test("handling: focus for every aftermath: link, the event after it; no URL or token is logged", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const order: string[] = [];
  const delivered: AppLinkEvent[] = [];
  const handlers = { focus: () => order.push("focus"), deliver: (e: AppLinkEvent) => (order.push("deliver"), delivered.push(e)) };
  handleAppLink(`aftermath://join/${TOKEN}`, handlers);
  handleAppLink("aftermath://signed-in", handlers);
  handleAppLink("aftermath://pair?v=2", handlers);
  handleAppLink("https://example.com", handlers);
  expect(order).toEqual(["focus", "deliver", "focus", "focus", "deliver"]);
  expect(delivered).toEqual([{ kind: "join", token: TOKEN }, { kind: "unsupported" }]);
  const logged = log.mock.calls.flat().join("\n");
  expect(logged).not.toContain(TOKEN);
  expect(logged).not.toContain("aftermath://");
});

test("installed on the app: open-url is always handled, and acts only through the handlers", () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const app = new EventEmitter();
  const focus = vi.fn();
  const deliver = vi.fn();
  installAppLinks(app as unknown as LinkSource, { focus, deliver });
  const open = (url: string) => {
    const event = { preventDefault: vi.fn() };
    app.emit("open-url", event, url);
    return event.preventDefault;
  };
  expect(open("https://example.com")).toHaveBeenCalledOnce();
  expect(focus).not.toHaveBeenCalled();
  expect(open("aftermath://signed-in")).toHaveBeenCalledOnce();
  expect(focus).toHaveBeenCalledOnce();
  expect(deliver).not.toHaveBeenCalled();
  open(`aftermath://join/${TOKEN}`);
  expect(deliver).toHaveBeenCalledWith({ kind: "join", token: TOKEN });
});
