import { describe, expect, it } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import { grouped, type Ran } from "./wsl.js";
import { COPY_REFUSED, COPY_VIRTUALIZATION, COPY_WSL_1, linuxUserName, parseDistros, pickDistro, setUpLinux, type SetupAction, type SetupDeps, SetupLeft, type SetupPage } from "./wsl-setup.js";

const ok = (out = ""): Ran => ({ code: 0, out, err: "" });
const no = (out = ""): Ran => ({ code: 1, out, err: "" });
const UBUNTU = "  NAME      STATE           VERSION\r\n* Ubuntu    Stopped         2\r\n";

/** A PC: `works` is WSL itself, `linux` an installed Ubuntu. */
const pc = (o: { works?: boolean; linux?: boolean; list?: string; root?: string; begun?: boolean; presses?: SetupAction[]; admin?: () => boolean; install?: () => Ran; there?: boolean; tools?: string; boots?: () => Ran }) => {
  const state = { works: o.works ?? true, linux: o.linux ?? false, begun: o.begun ?? false, restarted: false };
  const made: string[] = [];
  let person = o.root ?? "";
  const rooted = () => o.root !== undefined || o.linux !== true;
  const pages: SetupPage[] = [];
  const ran: string[] = [];
  const presses = [...(o.presses ?? [])];
  const deps: SetupDeps = {
    wsl: async (args) => {
      ran.push(args[0] as string);
      if (args[0] === "--list") return o.list !== undefined ? ok(o.list) : state.linux ? ok(UBUNTU) : no();
      if (args[0] === "--status") return state.works ? ok() : no();
      if (args[0] === "--install") {
        const r = o.install?.() ?? ok();
        if (r.code === 0) state.linux = true;
        return r;
      }
      return ok();
    },
    wslAsAdmin: async () => {
      ran.push("admin");
      return o.admin?.() ?? true;
    },
    bash: async (_distro, script, opts) => {
      if (script === "true") return o.boots?.() ?? ok();
      ran.push(script.includes("useradd") ? "user" : script.includes("tar -xzf") ? "unpack" : opts?.user === "root" ? "tools" : opts?.user === undefined ? "look" : `look as ${opts.user}`);
      if (script.includes("useradd")) {
        made.push(script);
        person = "ada";
        return ok("person: ada\n");
      }
      if (script.includes("uname -m")) return ok(`/home/ada\nx86_64\n${rooted() && opts?.user === undefined ? 0 : 1000}\n${o.there === true ? "there\n" : ""}missing: ${o.tools ?? ""}\nperson: ${person}\n`);
      return ok();
    },
    show: async (page) => void pages.push(page),
    pressed: async () => {
      const next = presses.shift();
      if (next === undefined) throw new SetupLeft("closed");
      return next;
    },
    restartPc: async () => void (state.restarted = true),
    begun: { get: () => state.begun, set: (on) => void (state.begun = on) },
    server: { id: "1.0.0-abc", machine: "x86_64", archive: "server.tar.gz" },
    userName: "Ada",
  };
  return { deps, pages, ran, state, made };
};

describe("the Linux the server runs in", () => {
  it("is the person's own, never Docker's and never WSL 1", () => {
    const list = parseDistros("  AD                     DURUM           SÜRÜM\r\n* docker-desktop         Running         2\r\n  Old                    Stopped         1\r\n  Debian GNU             Stopped         2\r\n  Ubuntu-24.04           Stopped         2\r\n");
    expect(list.map((d) => d.name)).toEqual(["docker-desktop", "Old", "Debian GNU", "Ubuntu-24.04"]);
    expect(pickDistro(list)).toBe("Ubuntu-24.04");
    expect(pickDistro(list.slice(0, 2))).toBeNull();
  });

  it("gets a plain user name", () => {
    expect(linuxUserName("Volkan Furkan Güner")).toBe("volkanfurkanguner");
    expect(linuxUserName("李雷")).toBe("me");
    expect(linuxUserName("root")).toBe("me");
    expect(linuxUserName("'; rm -rf /")).toBe("rm-rf");
  });
});

describe("setting it up", () => {
  it("shows and changes nothing when all of it is there", async () => {
    const { deps, pages, ran } = pc({ linux: true, there: true });
    expect(await setUpLinux(deps)).toEqual({ distro: "Ubuntu", dir: "/home/ada/.local/share/aftermath-app/1.0.0-abc" });
    expect(pages).toEqual([]);
    expect(ran).toEqual(["--list", "look"]);
  });

  it("only unpacks the server after an update", async () => {
    const { deps, pages, ran } = pc({ linux: true });
    await setUpLinux(deps);
    expect(pages).toEqual([{ page: "working", step: "server" }]);
    expect(ran).toEqual(["--list", "look", "unpack"]);
  });

  it("installs Linux, a user, the server and the tools on a PC with WSL alone", async () => {
    const { deps, pages, ran, made } = pc({ presses: ["setup"], tools: "bwrap" });
    await setUpLinux(deps);
    expect(pages.map((p) => ("step" in p ? p.step : p.page))).toEqual(["ask", "linux", "linux", "server", "tools"]);
    expect(ran).toEqual(["--list", "--list", "--status", "--install", "--list", "look", "user", "look as ada", "unpack", "tools"]);
    expect(made[0]).toContain("/etc/wsl.conf");
  });

  it("never runs as root in a Linux whose default it is, and leaves that default alone", async () => {
    const known = pc({ linux: true, root: "ada", there: true });
    expect(await setUpLinux(known.deps)).toMatchObject({ user: "ada" });
    expect(known.pages).toEqual([]);
    const alone = pc({ linux: true, root: "", there: true });
    expect(await setUpLinux(alone.deps)).toMatchObject({ user: "ada" });
    expect(alone.ran).toEqual(["--list", "look", "user", "look as ada"]);
    expect(alone.made[0]).not.toContain("wsl.conf");
  });

  it("says how to move an Ubuntu on WSL 1, and installs nothing over it", async () => {
    const { deps, pages, ran } = pc({ list: "  NAME      STATE           VERSION\r\n* Ubuntu    Stopped         1\r\n", presses: ["setup"] });
    await expect(setUpLinux(deps)).rejects.toBeInstanceOf(SetupLeft);
    expect(pages.at(-1)).toEqual({ page: "ask", note: COPY_WSL_1 });
    expect(ran).not.toContain("--install");
  });

  it("never runs what follows a script on its stdin", () => {
    const r = spawnSync("bash", ["-s"], { input: `${grouped("echo one\nfalse")}echo two\n`, encoding: "utf8" });
    expect([r.stdout, r.status]).toEqual(["one\n", 1]);
  });

  it("asks Windows for permission without WSL, then for a restart, and goes on by itself after it", async () => {
    const before = pc({ works: false, presses: ["setup", "restart-pc"] });
    await expect(setUpLinux(before.deps)).rejects.toBeInstanceOf(SetupLeft);
    expect(before.ran).toContain("admin");
    expect(before.pages.at(-1)).toEqual({ page: "restart" });
    expect(before.state).toMatchObject({ begun: true, restarted: true });

    const after = pc({ begun: true });
    await setUpLinux(after.deps);
    expect(after.pages.some((p) => p.page === "ask")).toBe(false);
    expect(after.ran).toContain("user");
    expect(after.state.begun).toBe(false);
  });

  it("does not restart for a person who said later", async () => {
    const { deps, state } = pc({ works: false, presses: ["setup", "later"] });
    await expect(setUpLinux(deps)).rejects.toBeInstanceOf(SetupLeft);
    expect(state).toMatchObject({ begun: true, restarted: false });
  });

  it("asks again when Windows did not get the permission", async () => {
    const { deps, pages, state } = pc({ works: false, admin: () => false, presses: ["setup"] });
    await expect(setUpLinux(deps)).rejects.toBeInstanceOf(SetupLeft);
    expect(pages.at(-1)).toEqual({ page: "ask", note: COPY_REFUSED });
    expect(state.begun).toBe(false);
  });

  it("says why an install failed, and tries again", async () => {
    let tries = 0;
    const { deps, pages } = pc({ presses: ["setup", "setup"], install: () => (tries++ === 0 ? no("Failed to fetch the list distribution.") : ok()) });
    await setUpLinux(deps);
    expect(pages).toContainEqual({ page: "ask", note: "Failed to fetch the list distribution." });
  });

  it("names virtualization instead of asking for one restart after another", async () => {
    const { deps, pages, state } = pc({ presses: ["setup"], boots: () => no("Error code: Wsl/Service/CreateInstance/CreateVm/HCS/0x80370102") });
    await expect(setUpLinux(deps)).rejects.toBeInstanceOf(SetupLeft);
    expect(pages.at(-1)).toEqual({ page: "ask", note: COPY_VIRTUALIZATION });
    expect(state.restarted).toBe(false);
  });
});
