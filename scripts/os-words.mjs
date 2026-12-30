/*
 * The app is written in macOS's words and keys ("This Mac", "Show in Finder", ⌘K). A build for Linux
 * or Windows (`AFTERMATH_TARGET_OS`) says the same in that system's: this Vite plugin rewrites the
 * text of string literals and templates, never names or code. One bundle serves one system, so nothing
 * decides at run time and no sentence can be forgotten.
 */

export const TARGET_OSES = ["mac", "linux", "windows"];

/** The system a build is for: `AFTERMATH_TARGET_OS`, else macOS. */
export const targetOs = (env = process.env) => {
  const os = env.AFTERMATH_TARGET_OS || "mac";
  if (!TARGET_OSES.includes(os)) throw new Error(`AFTERMATH_TARGET_OS must be one of ${TARGET_OSES.join(", ")}, not ${os}`);
  return os;
};

/** The system this machine runs, as a target. */
export const hostOs = (platform = process.platform) => (platform === "win32" ? "windows" : platform === "darwin" ? "mac" : "linux");

/** Whole sentences that say something else elsewhere, before the word by word rules. */
const SENTENCES = [
  ["Closing the window leaves Aftermath in the menu bar, with your agents running. Off: it stays in the Dock.", "Closing the window leaves Aftermath in the tray, with your agents running. Off: it quits."],
  ["Show in menu bar", "Show in the tray"],
  ["macOS said “No route to host”: it did not let Aftermath reach that address.", "The network said “No route to host”."],
  [
    "Check that Aftermath is allowed under Local Network on both Macs (System Settings › Privacy & Security › Local Network), that the other Mac's firewall lets Aftermath in,",
    "Check that the firewall on both computers lets Aftermath in,",
  ],
  [
    "Check that Aftermath is on under System Settings › Privacy & Security › Local Network, then quit and reopen Aftermath; if it is already on, turn it off and on again (after an update macOS may treat Aftermath as a new app).",
    "Check this computer's firewall and that both computers are on the same network.",
  ],
  ["Turn Aftermath on under System Settings › Privacy & Security › Local Network, then quit and reopen Aftermath.", "Let Aftermath through this computer's firewall."],
  ["(System Settings › Network › Firewall › Options)", ""],
  ["macOS or this network", "This network"],
  ["macOS is blocking", "The network is blocking"],
  ["seatbelt .env* blocking applies to Claude on macOS", "the sandbox blocks .env* files"],
  ["The display stays on too (no screen saver), and closing the lid on battery still puts the Mac to sleep.", "The display stays on too, and closing the lid may still put the computer to sleep."],
  ["Closing the lid on battery still puts the Mac to sleep.", "Closing the lid may still put the computer to sleep."],
  ["Reveal folder in Finder", "Open folder"],
  ["Open in Finder", "Open folder"],
  ["Mac app", "desktop app"],
  ["~/Library/Application Support/Aftermath", "~/.local/share/Aftermath"],
  ["~/Library/Logs/Aftermath", "~/.local/state/Aftermath"],
];

const WORDS = [
  [/\b(Show|Reveal|Revealing)( .+?)? in Finder\b/g, (_m, verb, what = "") => `${verb === "Revealing" ? "Showing" : "Show"}${what} in its folder`],
  [/\bin Finder\b/g, "in their folder"],
  [/\bmacOS Keychain\b/g, "system keyring"],
  [/\bKeychain\b/g, "keyring"],
  [/\bin the menu bar\b/g, "in the tray"],
  [/\bMacs\b/g, "computers"],
  [/\bMac\b/g, "computer"],
];

const KEY_NAMES = { "⌘": "Ctrl", "⌃": "Ctrl", "⌥": "Alt", "⇧": "Shift" };
const KEY_ORDER = ["Ctrl", "Alt", "Shift"];
const keyWords = (text) =>
  text.replace(/([⌘⌃⌥⇧]+)(\S?)/gu, (_m, glyphs, next) => {
    const held = KEY_ORDER.filter((name) => [...glyphs].some((g) => KEY_NAMES[g] === name)).join("+");
    // "(⌘↩ to send)" and "⌘Q" name a key after them; "⌘ alone" and `<kbd>⌘</kbd>` do not.
    return next === "" || next === ")" || next === '"' || next === "'" || next === "`" ? held + next : `${held}+${next}`;
  });

/** `text` (what a person reads) as a build for `os` says it. */
export const wordsFor = (os, text) => {
  if (os === "mac") return text;
  let out = text;
  for (const [mac, other] of SENTENCES) out = out.replaceAll(mac, other);
  for (const [mac, other] of WORDS) out = out.replace(mac, other);
  return keyWords(out);
};

const SAYS_MAC = /Mac|macOS|Keychain|Finder|menu bar|System Settings|~\/Library\/|[⌘⌃⌥⇧]/u;
/** Ours, not a dependency's: a library's own strings are its business. */
const OURS = /[\\/](?:apps|packages)[\\/](?!.*[\\/]node_modules[\\/])/;
/** Where the glyphs and "Mac" are data: the key tables, and this rule's own users. */
const LEFT_ALONE = /[\\/]lib[\\/]os\.ts$/;

/** Every string and template piece of `ast` with its place in the source. */
const literalsOf = (ast) => {
  const found = [];
  const visit = (node) => {
    if (Array.isArray(node)) {
      for (const n of node) visit(n);
      return;
    }
    if (node === null || typeof node !== "object" || typeof node.type !== "string") return;
    if (node.type === "ImportDeclaration" || node.type === "ExportAllDeclaration" || node.type === "ImportExpression") return;
    if ((node.type === "Literal" && typeof node.value === "string") || node.type === "TemplateElement") found.push([node.start, node.end]);
    for (const key of Object.keys(node)) if (key !== "type" && key !== "start" && key !== "end") visit(node[key]);
  };
  visit(ast);
  return found.sort((a, b) => a[0] - b[0]);
};

/** `code` (plain JavaScript) with its texts in `os`'s words, or null when none changes. */
export const rewriteWords = (os, code, parse) => {
  if (os === "mac" || !SAYS_MAC.test(code)) return null;
  let out = "";
  let at = 0;
  for (const [start, end] of literalsOf(parse(code))) {
    const raw = code.slice(start, end);
    const next = wordsFor(os, raw);
    if (next === raw || start < at) continue;
    out += code.slice(at, start) + next;
    at = end;
  }
  return at === 0 ? null : out + code.slice(at);
};

/** The plugin, and the build constant `__AFTERMATH_OS__` that `apps/web/src/lib/os.ts` reads. */
export const osWords = (os = targetOs()) => ({
  name: "aftermath-os-words",
  enforce: "post",
  config: () => ({ define: { __AFTERMATH_OS__: JSON.stringify(os) } }),
  transform(code, id) {
    if (os === "mac") return null;
    const file = id.split("?")[0];
    if (!OURS.test(file) || LEFT_ALONE.test(file) || !/\.[cm]?[jt]sx?$/.test(file)) return null;
    const out = rewriteWords(os, code, (c) => this.parse(c));
    return out === null ? null : { code: out, map: null };
  },
});
