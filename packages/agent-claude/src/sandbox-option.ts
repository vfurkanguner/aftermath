import { ENV_FILE_GLOB, isHostName, SANDBOX_PATH_MAX, type SandboxPathIssue, type SandboxPolicy } from "@aftermath/contracts";
import type { SandboxSettings } from "@anthropic-ai/claude-agent-sdk";
import { realpathSync } from "node:fs";
import { isAbsolute, normalize } from "node:path";

/**
 * Task 0's S2: open egress with no permission ask. With `network` omitted the sandbox asks
 * `canUseTool` as `SandboxNetworkAccess` for every host and refuses loopback; this form passes
 * both with no ask. Ruling R9-4: phase 9 sandboxes writes only, the network stays open, unless
 * the project's allowed hosts are on (`SandboxPolicy.allowedHosts`).
 */
export const SANDBOX_NETWORK = { allowedDomains: ["*"], allowLocalBinding: true } as const;

/** The turn-failure message of a sandbox that cannot start or a policy that is not valid. */
export const SANDBOX_UNAVAILABLE_MESSAGE =
  "The Bash sandbox could not start. This chat can be switched to Unsandboxed.";

const ROOT = "/";

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * The shape checks of one sandbox path (the first four of `SANDBOX_PATH_ISSUES`), shared by the
 * server's policy builder and this adapter's last-line check. Task 0's S4: the SDK accepts an
 * empty or relative `allowWrite` entry without failing, so nothing may rely on it to refuse one.
 */
export const sandboxPathShapeIssue = (
  path: unknown,
): Extract<SandboxPathIssue, "empty" | "relative" | "not-normalised" | "too-long"> | null => {
  if (typeof path !== "string" || path === "") return "empty";
  if (path !== path.trim() || CONTROL_CHARS.test(path)) return "not-normalised";
  if (!isAbsolute(path)) return "relative";
  // `.`/`..` segments, doubled separators and a trailing separator all change under normalize.
  if (normalize(path) !== path || (path !== ROOT && path.endsWith(ROOT))) return "not-normalised";
  // Bytes, not UTF-16 units: the limit is about what reaches the CLI and the seatbelt profile.
  if (Buffer.byteLength(path, "utf8") > SANDBOX_PATH_MAX) return "too-long";
  return null;
};

/**
 * AFT-597: whether `path` is at or under an `allowWrite` entry, as spelled (no realpath, no case
 * folding). The one rule both the server's `unixSocketDirsFor` (which keeps only such dirs) and
 * `policyIsSound` (which refuses any other) apply, so a dir the server offers is never one this
 * adapter then refuses (a symlinked cwd once made them disagree and ended every turn).
 */
export const insideWriteRoot = (path: string, allowWrite: ReadonlyArray<string>): boolean =>
  allowWrite.some((w) => w !== ROOT && (path === w || path.startsWith(`${w}/`)));

/**
 * The adapter's own last check of the policy it was handed (ruling R9-3): every entry passes the
 * shape checks, and no `allowWrite` entry is `/`. Anything else ends the turn as
 * `sandbox-unavailable`; an entry is never dropped or passed through.
 */
export const policyIsSound = (policy: SandboxPolicy): boolean =>
  policy.allowWrite.every((p) => sandboxPathShapeIssue(p) === null && p !== ROOT) &&
  policy.denyWrite.every((p) => sandboxPathShapeIssue(p) === null) &&
  policy.denyRead.every((p) => sandboxPathShapeIssue(p) === null) &&
  policy.allowRead.every((p) => sandboxPathShapeIssue(p) === null && p !== ROOT) &&
  // AFT-597: a socket dir is never `/` and always inside a write root (`unixSocketDirsFor`).
  (policy.allowUnixSockets ?? []).every(
    (p) => sandboxPathShapeIssue(p) === null && p !== ROOT && insideWriteRoot(p, policy.allowWrite),
  );

/**
 * AFT-611: the sandbox half of the `Read(**\/.env*)` deny rule (a Bash rule matches command text
 * only, so `cat .env` through a script would pass it): the turn folder's env files, as a glob the
 * CLI's macOS seatbelt takes. Only here, never in the `SandboxPolicy` other consumers read as
 * literal paths. Linux's bubblewrap takes no globs: none there. The seatbelt matches resolved
 * paths, so a folder reached through a symlink (`/tmp` is `/private/tmp`) gets both spellings.
 */
export const envFileDenyRead = (
  cwd: string | undefined,
  platform: NodeJS.Platform = process.platform,
  realpath: (path: string) => string = realpathOrSelf,
): string[] => {
  if (cwd === undefined || platform !== "darwin" || sandboxPathShapeIssue(cwd) !== null) return [];
  const spellings = [...new Set([cwd, realpath(cwd)])].filter((p) => sandboxPathShapeIssue(p) === null);
  return spellings.map((dir) => `${dir === ROOT ? "" : dir}/${ENV_FILE_GLOB}`);
};

const realpathOrSelf = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/**
 * The SDK option for a thread (spec §10.6 rulings 6 and 8). Unsandboxed passes `enabled: false`
 * explicitly: omitting the option would let the owner's `settings.json` decide. Sandboxed sets
 * every safety flag explicitly, never leaving one to an SDK default.
 */
export const sandboxOption = (
  policy: SandboxPolicy | null,
  cwd?: string,
  platform: NodeJS.Platform = process.platform,
): SandboxSettings =>
  policy === null
    ? { enabled: false }
    : {
        enabled: true,
        failIfUnavailable: true,
        allowUnsandboxedCommands: false,
        autoAllowBashIfSandboxed: false,
        // C0 §2 "Reads": `denyRead` reaches the CLI's seatbelt, so a sandboxed Bash cannot read
        // credential locations either (spike on card C0-8).
        filesystem: {
          allowWrite: [...policy.allowWrite],
          denyWrite: [...policy.denyWrite],
          denyRead: [...policy.denyRead, ...envFileDenyRead(cwd, platform)],
          // What the CLI and the agent's tools must still read inside a denied dir.
          allowRead: [...policy.allowRead],
        },
        // AFT-597: unix sockets only under the worktree and the CLI's sandbox temp dir (macOS; the
        // CLI emits a `subpath` bind and connect rule per entry). `sandboxPolicyFor`'s
        // `unixSocketDirsFor` says why these and nothing else (never docker.sock).
        network: {
          // The project's allowed hosts: any other is refused at once, never an ask (a card's turn
          // has nobody to answer). `strictAllowlist` also leaves out what the project's own
          // `.claude` settings would add.
          ...(policy.allowedHosts === undefined
            ? { allowedDomains: [...SANDBOX_NETWORK.allowedDomains] }
            : { allowedDomains: [...policy.allowedHosts], strictAllowlist: true }),
          allowLocalBinding: SANDBOX_NETWORK.allowLocalBinding,
          allowAllUnixSockets: false,
          ...(policy.allowUnixSockets === undefined || policy.allowUnixSockets.length === 0
            ? {}
            : { allowUnixSockets: [...policy.allowUnixSockets] }),
        },
      };

/** The CLI's line for a host that is not on the list, in its `<sandbox_violations>` block. */
const BLOCKED_HOST = /^deny network-outbound (\S+):\d+ \(host is not on the allow list\)$/;

/**
 * The hosts a Bash call was refused, from the structured result (`tool_use_result`) of its frame.
 * Only its `stderr` counts: the CLI merges what the command printed (both streams) into `stdout`
 * and writes its own block there, so a command cannot print a refusal that never happened.
 */
export const blockedHostsOf = (toolUseResult: unknown): ReadonlyArray<string> => {
  if (typeof toolUseResult !== "object" || toolUseResult === null) return [];
  const { stdout, stderr } = toolUseResult as { readonly stdout?: unknown; readonly stderr?: unknown };
  if (typeof stdout !== "string" || typeof stderr !== "string") return [];
  const hosts = stderr
    .split("\n")
    .map((line) => BLOCKED_HOST.exec(line.trim())?.[1]?.toLowerCase())
    .filter((h): h is string => h !== undefined && isHostName(h));
  return [...new Set(hosts)];
};
