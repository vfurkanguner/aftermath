import { describe, expect, test } from "vite-plus/test";
import { type HostKind, hostKind, openOnHost } from "./os-open.js";

const calls = async (kind: HostKind, args: string[], says: { ok: boolean; out: string } = { ok: true, out: "" }) => {
  const out: string[][] = [];
  await openOnHost(args, {
    kind,
    run: async (file, a) => (out.push([file, ...a]), says),
    start: async (file, a) => void out.push([file, ...a]),
  });
  return out;
};

describe("openOnHost", () => {
  test("Linux: the default app, or the file manager with the item selected", async () => {
    expect(await calls("linux", ["/home/a/b c.pdf"])).toEqual([["xdg-open", "/home/a/b c.pdf"]]);
    const [shown, ...rest] = await calls("linux", ["-R", "/home/a/b, c.pdf"]);
    expect(shown?.at(-2)).toBe("array:string:file:///home/a/b%2C%20c.pdf");
    expect(rest).toEqual([]);
  });

  test("Linux without such a file manager: the folder opens", async () => {
    expect((await calls("linux", ["-R", "/home/a/b.pdf"], { ok: false, out: "" }))[1]).toEqual(["xdg-open", "/home/a"]);
  });

  test("inside Windows: Explorer, by the path's Windows name; what may run is only shown", async () => {
    const says = { ok: true, out: "\\\\wsl.localhost\\Aftermath\\home\\a\\x\n" };
    const name = "\\\\wsl.localhost\\Aftermath\\home\\a\\x";
    expect((await calls("wsl", ["/home/a/x"], says))[1]).toEqual(["explorer.exe", name]);
    expect((await calls("wsl", ["-R", "/home/a/x"], says))[1]).toEqual(["explorer.exe", `/select,${name}`]);
    for (const n of ["x.js", "x.PIF", "x.appinstaller", "x.exe.", "x.exe ", ".exe", "x.docm"]) expect((await calls("wsl", [`/home/a/${n}`], says))[1]).toEqual(["explorer.exe", `/select,${name}`]);
    expect((await calls("wsl", ["/home/a/x.PDF"], says))[1]).toEqual(["explorer.exe", name]);
    await expect(calls("wsl", ["/home/a/x"], { ok: false, out: "" })).rejects.toThrow("no Windows name");
  });

  test("which host", () => {
    expect(hostKind("darwin", () => true)).toBe("mac");
    expect(hostKind("linux", () => true)).toBe("wsl");
    expect(hostKind("linux", () => false)).toBe("linux");
  });
});
