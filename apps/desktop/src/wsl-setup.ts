import { type LinuxPlace, quoted, type Ran } from "./wsl.js";

/*
 * Windows, before the server can start: a Linux to run it in, the server unpacked there, and what the
 * agents need (git, the sandbox). Each step looks first, so an ordinary start asks nothing and shows
 * nothing; only what is missing is set up, with a page saying so.
 */

/** The Linux installed when the PC has none. */
export const OWN_DISTRO = "Ubuntu";
/** Docker's own machines hold no person's files. */
const NOT_A_PERSONS = /^(?:docker-desktop|rancher-desktop|podman-)/i;

export interface Distro {
  readonly name: string;
  readonly isDefault: boolean;
  readonly version: number;
}

/** `wsl --list --verbose`: the header's words are in the PC's language, the rows are not read by them. */
export const parseDistros = (text: string): Distro[] =>
  text.split(/\r?\n/).flatMap((line) => {
    const m = /^(\*?)\s*(\S.*?)\s{2,}\S.*?\s+([12])\s*$/.exec(line.trim());
    return m === null ? [] : [{ isDefault: m[1] === "*", name: m[2] as string, version: Number(m[3]) }];
  });

/** The person's own Linux when they have one; the sandbox needs WSL 2. */
export const pickDistro = (all: ReadonlyArray<Distro>): string | null => {
  const usable = all.filter((d) => d.version === 2 && !NOT_A_PERSONS.test(d.name));
  return (usable.find((d) => d.isDefault) ?? usable.find((d) => d.name.startsWith(OWN_DISTRO)) ?? usable[0])?.name ?? null;
};

/** The server this app carries (`resources/linux/server.json`, `scripts/package-windows.mjs`). */
export interface CarriedServer {
  /** Its version and content, a folder name: another one is another folder. */
  readonly id: string;
  /** `x86_64` or `aarch64`, as `uname -m` says it. */
  readonly machine: string;
  readonly archive: string;
}

export type SetupStep = "linux" | "server" | "tools";
export type SetupPage =
  | { readonly page: "ask"; readonly note?: string }
  | { readonly page: "working"; readonly step: SetupStep }
  | { readonly page: "restart" }
  | { readonly page: "failed"; readonly why: string };
export type SetupAction = "setup" | "restart-pc" | "later" | "retry";

export interface SetupDeps {
  readonly wsl: (args: ReadonlyArray<string>, timeoutMs?: number) => Promise<Ran>;
  /** `wsl.exe` with the person's permission (Windows asks); false when they refused. */
  readonly wslAsAdmin: (args: ReadonlyArray<string>) => Promise<boolean>;
  readonly bash: (distro: string, script: string, opts?: { readonly root?: boolean; readonly file?: string; readonly timeoutMs?: number }) => Promise<Ran>;
  readonly show: (page: SetupPage) => Promise<void>;
  /** The next button pressed on the page. */
  readonly pressed: () => Promise<SetupAction>;
  readonly restartPc: () => Promise<void>;
  /** Whether a setup was begun and Windows was to restart (kept across it). */
  readonly begun: { readonly get: () => boolean; readonly set: (on: boolean) => void };
  readonly server: CarriedServer;
  readonly userName: string;
}

export class SetupLeft extends Error {}

const LOOK_MS = 60_000;
const VIRTUALIZATION = /0x80370102|HCS_E_HYPERV_NOT_INSTALLED|virtuali[sz]ation/i;
export const COPY_REFUSED = "Windows did not get your permission. Try again when you are ready.";
export const COPY_VIRTUALIZATION = "Virtualization is off on this PC. Turn it on in its BIOS or UEFI settings, then open Aftermath again.";
const COPY_NO_LINUX = "Linux did not start.";
const COPY_ANOTHER_CPU = "This download is for another kind of processor. Get the one for this PC from getaftermath.co.";

const last = (r: Ran): string => `${r.out}\n${r.err}`.trim().split(/\r?\n/).slice(-6).join("\n").trim();
const orElse = (text: string, other: string): string => (text === "" ? other : text);

/** A user of that Linux's own, as its first start would have asked for: Linux user names are plain. */
export const linuxUserName = (windowsName: string): string => {
  const plain = windowsName.normalize("NFKD").toLowerCase().replace(/[^a-z0-9_-]/g, "").replace(/^[^a-z_]+/, "").slice(0, 31);
  return plain === "" || plain === "root" ? "me" : plain;
};

const FOLDER = ".local/share/aftermath-app";
const TOOLS = "git bwrap socat rg";
const missingTools = `for t in ${TOOLS}; do command -v $t >/dev/null 2>&1 || printf '%s ' $t; done`;
/** By each system's own package manager; the names are the same but for ripgrep's and bubblewrap's commands. */
const installTools = `
export DEBIAN_FRONTEND=noninteractive
p="git bubblewrap socat ripgrep ca-certificates"
if command -v apt-get >/dev/null; then apt-get update -q && apt-get install -y -q $p
elif command -v dnf >/dev/null; then dnf install -y -q $p
elif command -v pacman >/dev/null; then pacman -Sy --noconfirm --needed $p
elif command -v zypper >/dev/null; then zypper -n install $p
elif command -v apk >/dev/null; then apk add $p
else echo "Install these in Linux, then try again: $p"; exit 1; fi </dev/null 2>&1`;

/** Until there is a Linux: asks, installs, restarts. */
const linuxOf = async (d: SetupDeps): Promise<{ readonly distro: string; readonly fresh: boolean }> => {
  const look = async (): Promise<string | null> => {
    const r = await d.wsl(["--list", "--verbose"], LOOK_MS);
    return r.code === 0 ? pickDistro(parseDistros(r.out)) : null;
  };
  const found = await look();
  if (found !== null && !d.begun.get()) return { distro: found, fresh: false };
  // Windows restarted into the setup: it goes on by itself.
  let asked = d.begun.get();
  let note: string | undefined;
  for (;;) {
    if (!asked) {
      await d.show({ page: "ask", ...(note === undefined ? {} : { note }) });
      if ((await d.pressed()) !== "setup") continue;
    }
    asked = false;
    note = undefined;
    await d.show({ page: "working", step: "linux" });
    let distro = await look();
    let said = "";
    if (distro === null) {
      const works = (await d.wsl(["--status"], LOOK_MS)).code === 0;
      const install = ["--install", "-d", OWN_DISTRO, "--no-launch"];
      if (works) {
        const r = await d.wsl(install);
        said = last(r);
        if (r.code !== 0) {
          d.begun.set(false);
          note = VIRTUALIZATION.test(said) ? COPY_VIRTUALIZATION : orElse(said, COPY_NO_LINUX);
          continue;
        }
      } else if (!(await d.wslAsAdmin(install))) {
        note = COPY_REFUSED;
        continue;
      }
      distro = await look();
    }
    if (distro !== null) {
      const up = await d.bash(distro, "true", { root: true, timeoutMs: 5 * LOOK_MS });
      if (up.code === 0) {
        const fresh = d.begun.get() || found === null;
        d.begun.set(false);
        return { distro, fresh };
      }
      said = last(up);
    }
    if (VIRTUALIZATION.test(said)) {
      note = COPY_VIRTUALIZATION;
      continue;
    }
    if (d.begun.get()) {
      // It has restarted already and Linux still is not there: another restart would not help.
      d.begun.set(false);
      note = orElse(said, COPY_NO_LINUX);
      continue;
    }
    d.begun.set(true);
    await d.show({ page: "restart" });
    for (;;) {
      const action = await d.pressed();
      if (action === "later") throw new SetupLeft("the restart waits");
      if (action === "restart-pc") {
        await d.restartPc();
        throw new SetupLeft("restarting");
      }
    }
  }
};

/** Where the server is in Linux, set up when it is not; throws `SetupLeft` when the person leaves it for later. */
export const setUpLinux = async (d: SetupDeps): Promise<LinuxPlace> => {
  const { distro, fresh } = await linuxOf(d);
  const step = async (name: SetupStep, script: string, opts: { readonly root?: boolean; readonly file?: string } = {}): Promise<Ran> => {
    for (;;) {
      await d.show({ page: "working", step: name });
      const r = await d.bash(distro, script, opts);
      if (r.code === 0) return r;
      await d.show({ page: "failed", why: orElse(last(r), COPY_NO_LINUX) });
      while ((await d.pressed()) !== "retry");
    }
  };

  // A Linux installed just now has root alone, and an agent never runs as root.
  if (fresh) {
    const name = quoted(linuxUserName(d.userName));
    const r = await step(
      "linux",
      `if [ "$(awk -F: '$3 >= 1000 && $3 < 60000' /etc/passwd | wc -l)" = 0 ]; then
      useradd -m -s /bin/bash ${name} && { usermod -aG sudo ${name} 2>/dev/null || usermod -aG wheel ${name} 2>/dev/null || true; } &&
      printf '\\n[user]\\ndefault=%s\\n' ${name} >> /etc/wsl.conf && echo made; fi`,
      { root: true },
    );
    // The new default user holds from that Linux's next start.
    if (r.out.includes("made")) await d.wsl(["--terminate", distro], LOOK_MS);
  }

  const id = quoted(d.server.id);
  const seen = await d.bash(distro, `printf '%s\\n' "$HOME" "$(uname -m)"; [ -f "$HOME/${FOLDER}/"${id}/.done ] && echo there; echo "missing: $(${missingTools})"`, { timeoutMs: 5 * LOOK_MS });
  const [home = "", machine = ""] = seen.out.split(/\r?\n/);
  if (seen.code !== 0 || !home.startsWith("/")) throw new Error(orElse(last(seen), COPY_NO_LINUX));
  if (machine !== d.server.machine) throw new Error(COPY_ANOTHER_CPU);
  const dir = `${home}/${FOLDER}/${d.server.id}`;
  if (!seen.out.split(/\r?\n/).includes("there")) {
    // Beside the last one until it is whole; the older ones go once it is.
    await step(
      "server",
      `cd && mkdir -p ${FOLDER} && cd ${FOLDER} && rm -rf ${id}.part && mkdir ${id}.part && tar -xzf - -C ${id}.part && touch ${id}.part/.done &&
      rm -rf ${id} && mv ${id}.part ${id} && for old in *; do [ "$old" = ${id} ] || rm -rf -- "$old"; done`,
      { file: d.server.archive },
    );
  }
  if (/^missing: \S/m.test(seen.out)) await step("tools", installTools, { root: true });
  return { distro, dir };
};
