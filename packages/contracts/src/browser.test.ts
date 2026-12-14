import { Schema } from "effect";
import { describe, expect, test } from "vite-plus/test";
import {
  BROWSER_TAB_CAP_DEFAULT,
  BrowserPrefs,
  clampBrowserTabCap,
  isHtmlPath,
  isWebUrl,
  normaliseTypedUrl,
  parseAllowlistEntry,
  urlAllowed,
} from "./browser.js";

describe("browser tab cap", () => {
  test("prefs stored before the cap existed decode with the default", () => {
    const decoded = Schema.decodeUnknownSync(BrowserPrefs)({ claudeUsesBrowser: true, agentAllowlist: [] });
    expect(decoded.tabCap).toBe(BROWSER_TAB_CAP_DEFAULT);
  });
  test("prefs stored before the Chrome import existed: on, never asked, every project", () => {
    const decoded = Schema.decodeUnknownSync(BrowserPrefs)({ claudeUsesBrowser: true, agentAllowlist: [] });
    expect(decoded).toMatchObject({ chromeImport: true, chromeImportPrompt: "unasked", chromeImportProjects: null });
    expect(() => Schema.decodeUnknownSync(BrowserPrefs)({ claudeUsesBrowser: true, agentAllowlist: [], chromeImportPrompt: "maybe" })).toThrow();
  });
  test("clamped to a whole number in range; junk is the default", () => {
    expect(clampBrowserTabCap(0)).toBe(1);
    expect(clampBrowserTabCap(3.4)).toBe(3);
    expect(clampBrowserTabCap(1000)).toBe(32);
    expect(clampBrowserTabCap(Number.NaN)).toBe(BROWSER_TAB_CAP_DEFAULT);
    expect(clampBrowserTabCap(undefined)).toBe(BROWSER_TAB_CAP_DEFAULT);
  });
});

describe("parseAllowlistEntry", () => {
  test("host, wildcard and port", () => {
    expect(parseAllowlistEntry("localhost")).toEqual({ host: "localhost", wildcard: false, port: null });
    expect(parseAllowlistEntry(" *.Example.com ")).toEqual({ host: "example.com", wildcard: true, port: null });
    expect(parseAllowlistEntry("127.0.0.1:3000")).toEqual({ host: "127.0.0.1", wildcard: false, port: "3000" });
  });
  test("refuses schemes, paths, empty and bad ports", () => {
    for (const bad of ["", "http://x.com", "x.com/a", "x.com:0", "x.com:99999", "*.", "a b"]) {
      expect(parseAllowlistEntry(bad)).toBeNull();
    }
  });
});

describe("urlAllowed", () => {
  test("an empty list allows every http(s) URL, nothing else", () => {
    expect(urlAllowed("https://anything.example/x", [])).toBe(true);
    expect(urlAllowed("http://localhost:5173/", [])).toBe(true);
    expect(urlAllowed("file:///etc/passwd", [])).toBe(false);
    expect(urlAllowed("javascript:alert(1)", [])).toBe(false);
    expect(urlAllowed("not a url", [])).toBe(false);
  });
  test("matches hosts, subdomains and ports", () => {
    const list = ["localhost", "*.example.com", "127.0.0.1:3000"];
    expect(urlAllowed("http://localhost:5173/", list)).toBe(true);
    expect(urlAllowed("https://a.example.com/", list)).toBe(true);
    expect(urlAllowed("https://example.com/", list)).toBe(false);
    expect(urlAllowed("https://evil-example.com/", list)).toBe(false);
    expect(urlAllowed("http://127.0.0.1:3000/x", list)).toBe(true);
    expect(urlAllowed("http://127.0.0.1:3001/x", list)).toBe(false);
    expect(urlAllowed("https://other.org/", list)).toBe(false);
  });
  test("a default port counts as named", () => {
    expect(urlAllowed("https://x.org/", ["x.org:443"])).toBe(true);
    expect(urlAllowed("http://x.org/", ["x.org:443"])).toBe(false);
  });
});

describe("normaliseTypedUrl", () => {
  test("adds http for localhost-style hosts and https for the rest", () => {
    expect(normaliseTypedUrl("localhost:5173")).toBe("http://localhost:5173/");
    expect(normaliseTypedUrl("127.0.0.1:8080/a")).toBe("http://127.0.0.1:8080/a");
    expect(normaliseTypedUrl("app.localhost")).toBe("http://app.localhost/");
    expect(normaliseTypedUrl("example.com")).toBe("https://example.com/");
    expect(normaliseTypedUrl("example.com:8443/x")).toBe("https://example.com:8443/x");
    expect(normaliseTypedUrl("http://example.com")).toBe("http://example.com/");
  });
  test("refuses other schemes and junk", () => {
    for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,x", "", "a b", "chrome://settings"]) {
      expect(normaliseTypedUrl(bad)).toBeNull();
    }
  });
});

test("isWebUrl and isHtmlPath", () => {
  expect(isWebUrl("https://x.org")).toBe(true);
  expect(isWebUrl("about:blank")).toBe(false);
  expect(isHtmlPath("out/index.HTML")).toBe(true);
  expect(isHtmlPath("a.htm")).toBe(true);
  expect(isHtmlPath("a.html.txt")).toBe(false);
});
