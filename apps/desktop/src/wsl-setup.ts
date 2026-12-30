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

/** The person's Ubuntu on WSL 1: installing one again would only open it. */
const oldUbuntu = (all: ReadonlyArray<Distro>): boolean => all.some((d) => d.version === 1 && d.name === OWN_DISTRO);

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
  readonly bash: (distro: string, script: string, opts?: { readonly user?: string | undefined; readonly file?: string; readonly timeoutMs?: number }) => Promise<Ran>;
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
export const COPY_WSL_1 = `Your ${OWN_DISTRO} runs on WSL 1, and Aftermath needs WSL 2. In a Windows terminal, run: wsl --set-version ${OWN_DISTRO} 2`;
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

/** The first person's own user in that Linux. */
const PERSON = `awk -F: '$3 >= 1000 && $3 < 60000 && $6 ~ "^/home/" { print $1; exit }' /etc/passwd`;
const personOf = (lines: ReadonlyArray<string>): string | undefined => lines.map((l) => /^person: ([a-z_][a-z0-9_.-]*)$/i.exec(l)?.[1]).find((n) => n !== undefined);
/** Makes one. Only the Linux this app installed gets it as its default; a person's own is left as it is. */
const makePerson = (name: string, makeDefault: boolean): string => `
for u in ${quoted(name)} aftermath; do useradd -m -s /bin/bash "$u" || adduser -D "$u" && break; done
u=$(${PERSON}); [ -n "$u" ] || exit 1
usermod -aG sudo "$u" 2>/dev/null || usermod -aG wheel "$u" 2>/dev/null
${makeDefault ? `printf '\\n[user]\\ndefault=%s\\n' "$u" >> /etc/wsl.conf` : ""}
echo "person: $u"`;

/** Until there is a Linux: asks, installs, restarts. */
const linuxOf = async (d: SetupDeps): Promise<{ readonly distro: string; readonly fresh: boolean }> => {
  let old = false;
  const look = async (): Promise<string | null> => {
    const r = await d.wsl(["--list", "--verbose"], LOOK_MS);
    const all = r.code === 0 ? parseDistros(r.out) : [];
    old = oldUbuntu(all);
    return pickDistro(all);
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
    if (distro === null && !old) {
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
    if (distro === null && old) {
      d.begun.set(false);
      note = COPY_WSL_1;
      continue;
    }
    if (distro !== null) {
      const up = await d.bash(distro, "true", { user: "root", timeoutMs: 5 * LOOK_MS });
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
  const step = async (name: SetupStep, script: string, opts: { readonly user?: string | undefined; readonly file?: string } = {}): Promise<Ran> => {
    for (;;) {
      await d.show({ page: "working", step: name });
      const r = await d.bash(distro, script, opts);
      if (r.code === 0) return r;
      await d.show({ page: "failed", why: orElse(last(r), COPY_NO_LINUX) });
      while ((await d.pressed()) !== "retry");
    }
  };

  const id = quoted(d.server.id);
  let user: string | undefined;
  const look = async (): Promise<{ readonly home: string; readonly uid: string; readonly lines: ReadonlyArray<string> }> => {
    const r = await d.bash(
      distro,
      `printf '%s\\n' "$HOME" "$(uname -m)" "$(id -u)"; [ -f "$HOME/${FOLDER}/"${id}/.done ] && echo there
      echo "missing: $(${missingTools})"; echo "person: $(${PERSON})"`,
      { user, timeoutMs: 5 * LOOK_MS },
    );
    const lines = r.out.split(/\r?\n/);
    const [home = "", machine = "", uid = ""] = lines;
    if (r.code !== 0 || !home.startsWith("/")) throw new Error(orElse(last(r), COPY_NO_LINUX));
    if (machine !== d.server.machine) throw new Error(COPY_ANOTHER_CPU);
    return { home, uid, lines };
  };
  let seen = await look();
  // An agent never runs as root: not in a Linux installed just now, nor in one whose own default it is.
  if (seen.uid === "0") {
    user = personOf(seen.lines) ?? personOf((await step("linux", makePerson(linuxUserName(d.userName), fresh), { user: "root" })).out.split(/\r?\n/));
    if (user === undefined) throw new Error(COPY_NO_LINUX);
    seen = await look();
    if (seen.uid === "0") throw new Error(COPY_NO_LINUX);
  }
  const { home, lines } = seen;
  const dir = `${home}/${FOLDER}/${d.server.id}`;
  if (!lines.includes("there")) {
    // Beside the last one until it is whole; the older ones go once it is.
    await step(
      "server",
      `cd && mkdir -p ${FOLDER} && cd ${FOLDER} && rm -rf ${id}.part && mkdir ${id}.part && tar -xzf - -C ${id}.part && touch ${id}.part/.done &&
      rm -rf ${id} && mv ${id}.part ${id} && for old in *; do [ "$old" = ${id} ] || rm -rf -- "$old"; done`,
      { user, file: d.server.archive },
    );
  }
  if (lines.some((l) => /^missing: \S/.test(l))) await step("tools", installTools, { user: "root" });
  return { distro, dir, ...(user === undefined ? {} : { user }) };
};
