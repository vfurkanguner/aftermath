import { EventEmitter } from "node:events";
import { expect, test, vi } from "vite-plus/test";
import { appLinkAction, FOCUS_LINK, installAppLinks, type LinkSource } from "./app-link.js";

/*
 * `aftermath://` links: the auth Worker's /done page opens `aftermath://signed-in`, which only brings
 * the window to the front. Any page can open a link, so every other one does nothing.
 */

test("the sign-in's link (and only it) focuses the window", () => {
  expect(FOCUS_LINK).toBe("aftermath://signed-in");
  expect(appLinkAction("aftermath://signed-in")).toBe("focus");
  expect(appLinkAction("aftermath://signed-in/")).toBe("focus");
  expect(appLinkAction("AFTERMATH://signed-in")).toBe("focus");
});

test("any other path, a query, a fragment or another scheme is ignored", () => {
  for (const link of [
    "aftermath://signed-in?token=abc",
    "aftermath://signed-in#code=abc",
    "aftermath://signed-in/extra",
    "aftermath://user:pw@signed-in",
    "aftermath://signed-in:1234",
    "aftermath://pair?v=2&h=x",
    "aftermath://server?h=x",
    "aftermath://auth/callback?code=x",
    "aftermath://",
    "aftermath:signed-in",
    "https://signed-in",
    "not a url",
    "",
  ]) {
    expect(appLinkAction(link), link).toBe("ignore");
  }
});

test("installed on the app: open-url is always handled, and focuses only for the sign-in's link", () => {
  const app = new EventEmitter();
  const focus = vi.fn();
  installAppLinks(app as unknown as LinkSource, focus);
  const open = (url: string) => {
    const event = { preventDefault: vi.fn() };
    app.emit("open-url", event, url);
    return event.preventDefault;
  };
  expect(open("aftermath://pair?v=2")).toHaveBeenCalledOnce();
  expect(focus).not.toHaveBeenCalled();
  expect(open("aftermath://signed-in")).toHaveBeenCalledOnce();
  expect(focus).toHaveBeenCalledOnce();
});
