import { createHash, randomBytes } from "node:crypto";
import { OUTSIDE_TERMINAL_NAME } from "@aftermath/contracts";
import type { McpAnswer } from "./mcp.js";
import { clientIdOf, type OutsideRegistry } from "./registry.js";

/*
 * The app's side of the `aftermath` command (`command.ts`): the words typed in, the same tools
 * other agents use behind them, plain text out. It signs in as every outside agent does; the
 * code's other half stays here, as the script has no way to make one.
 */

const USAGE = `Use Aftermath from the terminal. It works on the project of the folder you are in.

  aftermath connect                        let this terminal in
  aftermath projects                       the projects open to it
  aftermath thread start "MESSAGE"         start a thread and wait for its answer
  aftermath thread send ID "MESSAGE"       say more in a thread started here
  aftermath thread read ID                 what was said in a thread
  aftermath card add "TITLE"               add a card to the board

  --project NAME   another project
  --agent ID       which agent works on it
  --no-wait        do not wait for the answer`;

const CALLBACK = "http://localhost/command";
const OPTIONS = ["project", "agent", "title"] as const;

export type CallTool = (name: string, input: Readonly<Record<string, unknown>>) => Promise<McpAnswer>;

/** The words and `--options` of a command line; an unknown option is an error. */
const parse = (args: ReadonlyArray<string>): { readonly words: string[]; readonly options: Partial<Record<(typeof OPTIONS)[number], string>>; readonly wait: boolean } | string => {
  const words: string[] = [];
  const options: Partial<Record<(typeof OPTIONS)[number], string>> = {};
  let wait = true;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) {
      words.push(arg);
      continue;
    }
    const [name, given] = arg.slice(2).split(/=(.*)/s) as [string, string | undefined];
    if (name === "help") return USAGE;
    if (name === "no-wait") wait = false;
    else if ((OPTIONS as ReadonlyArray<string>).includes(name)) {
      const value = given ?? args[++i];
      if (value === undefined || value === "") return `--${name} needs a value`;
      options[name as (typeof OPTIONS)[number]] = value;
    } else return `there is no --${name}`;
  }
  return { words, options, wait };
};

const said = (a: McpAnswer): string => `${a.isError === true ? "error" : "ok"}\n${a.text}`;

export const runTerminal = async (args: ReadonlyArray<string>, cwd: string, call: CallTool): Promise<string> => {
  const line = parse(args);
  if (typeof line === "string") return line === USAGE ? `ok\n${USAGE}` : `error\n${line}`;
  const [command, sub, first = "", ...rest] = line.words;
  const { options } = line;
  const project = options.project ?? cwd;
  const message = rest.join(" ");
  if (command === undefined || command === "help") return `ok\n${USAGE}`;
  if (command === "projects") return said(await call("list_projects", {}));
  if (command === "card" && sub === "add" && first !== "") return said(await call("add_card", { project, title: [first, ...rest].join(" ") }));
  if (command === "thread" && first !== "") {
    if (sub === "read") return said(await call("read_thread", { thread: first }));
    if (sub === "start") {
      const started = await call("start_thread", { ...options, project, message: [first, ...rest].join(" ") });
      const id = /^Started thread (\S+)/.exec(started.text)?.[1];
      if (started.isError === true || id === undefined) return said(started);
      return line.wait ? `wait ${id}\nStarted thread ${id}` : `ok\n${id}`;
    }
    if (sub === "send" && message !== "") {
      const sent = await call("send_message", { thread: first, message });
      return sent.isError === true ? said(sent) : line.wait ? `wait ${first}` : `ok\n${first}`;
    }
    if (sub === "wait") {
      const answer = await call("wait_for_answer", { thread: first });
      if (answer.going === undefined) return said(answer);
      return answer.going === "owner" ? `wait ${first}\nIt waits for your yes in Aftermath.` : `wait ${first}`;
    }
  }
  return `error\nthat is not a command. aftermath help lists them`;
};

/** The script's sign-in: asks the owner first, then gives the token to whoever holds the request's id. */
export const makeTerminalSignIn = (registry: OutsideRegistry) => {
  const verifiers = new Map<string, string>();
  const client = clientIdOf({ name: OUTSIDE_TERMINAL_NAME, redirects: [CALLBACK] });
  return (id: string | null): string => {
    if (id === null) {
      const verifier = randomBytes(32).toString("base64url");
      const asked = registry.authorize(
        new URLSearchParams({ response_type: "code", client_id: client, redirect_uri: CALLBACK, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" }),
      );
      if (!asked.ok) return `error\n${asked.error}`;
      verifiers.clear();
      verifiers.set(asked.id, verifier);
      return `ok\n${asked.id}`;
    }
    const verifier = verifiers.get(id);
    const next = registry.next(id);
    if (verifier === undefined || next === undefined) return "error\nnobody answered in Aftermath";
    if (next === null) return "wait";
    verifiers.delete(id);
    const code = new URL(next).searchParams.get("code");
    const token = code === null ? null : registry.exchange(new URLSearchParams({ grant_type: "authorization_code", client_id: client, redirect_uri: CALLBACK, code, code_verifier: verifier }));
    return token === null ? "error\nAftermath did not allow it" : `ok\n${token}`;
  };
};
