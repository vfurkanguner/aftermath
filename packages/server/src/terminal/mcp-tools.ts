import {
  TERMINAL_SERVER_NAME,
  TERMINAL_TOOL_COMMAND_MAX,
  type TerminalInfo,
  terminalToolMarker,
  type TurnToolResult,
  type TurnToolServer,
  typeableAtPrompt,
  withSideRevealParam,
} from "@aftermath/contracts";
import { Effect } from "effect";
import type { TurnCaller } from "../chat/chat-service.js";

/*
 * Card AFT-548: Claude's terminal tool (`aftermath-terminal`), on an owner chat's own turn (never a
 * card's, an unattended one or a remote non-owner's: the same as the browser tools). `terminal_open`
 * opens a shell in the chat's folder, as the owner's own Terminal tab would, and the side panel
 * shows it in the chat's Terminal tab (`side-reveal.ts`, from the `[terminal:<id>]` in the result).
 * It is for what the owner must type themselves: a password, a 2FA code, an ssh host-key prompt.
 *
 * The shell runs outside the agent's sandbox, as every Terminal tab does, so the agent never drives
 * it: a command is only typed at the prompt (no control characters at all, so never a Return) for
 * the owner to read and run, and the agent never reads its output or types into it afterwards.
 */

export const TERMINAL_TOOL_COPY = {
  notTypeable: "command must be one line of plain text (no Return, tab or other control characters): it is typed at the prompt for the owner to run.",
  tooLong: (max: number) => `Too long: at most ${max} characters.`,
  unavailable: "Could not open a terminal for this chat (its folder is missing, or too many terminals are open).",
  opened: (id: string, typed: boolean) =>
    `Opened a terminal in this chat's folder, in its Terminal tab of the side panel ${terminalToolMarker(id)}. ${
      typed ? "The command is typed at its prompt, not run: the owner reads it and presses Return. " : ""
    }You cannot read its output or type into it: ask the owner to tell you when they are done.`,
} as const;

/** The two terminal-service calls the tool makes (the service's `open` and `write`). */
export interface TerminalToolsOptions {
  readonly open: (input: { readonly projectId: string; readonly threadId: string; readonly cols: number; readonly rows: number }) => Effect.Effect<TerminalInfo, unknown>;
  readonly write: (terminalId: string, data: string) => Effect.Effect<void, unknown>;
  /** Tests: the wait before typing (default `PROMPT_DELAY_MS`). */
  readonly promptDelayMs?: number;
}

export interface TerminalToolsTurn {
  readonly threadId: string;
  readonly projectId: string;
  readonly caller: TurnCaller;
  readonly cardTurn: boolean;
  readonly unattended: boolean;
}

export const terminalToolsAllowedFor = (turn: TerminalToolsTurn): boolean =>
  turn.caller !== "remote-non-owner" && !turn.cardTurn && !turn.unattended;

/**
 * How long a new shell gets to start and print its prompt before the command is typed: typed
 * earlier, the terminal echoes it once above the prompt too.
 */
const PROMPT_DELAY_MS = 600;

/** The size a new terminal opens at, until its tab's view sends its own. */
const START = { cols: 100, rows: 30 } as const;

const refused = (text: string): TurnToolResult => ({ text, isError: true });

export const terminalToolServer = (opts: TerminalToolsOptions, turn: TerminalToolsTurn): TurnToolServer => ({
  name: TERMINAL_SERVER_NAME,
  tools: withSideRevealParam(TERMINAL_SERVER_NAME, [
    {
      name: "terminal_open",
      description:
        "Open a terminal (the owner's shell, in this chat's folder) in this chat's Terminal tab of Aftermath's side panel, which Aftermath shows to the owner. Use it when the owner must type something themselves: a password, a 2FA code, an ssh host-key prompt, an interactive login. command (optional) is typed at the prompt but never run: the owner reads it and presses Return. You cannot read the terminal's output or type into it.",
      params: [{ name: "command", description: `One line typed at the prompt for the owner to run (at most ${TERMINAL_TOOL_COMMAND_MAX} characters).`, required: false }],
      call: (input) => {
        const raw = input["command"];
        const given = typeof raw === "string" ? raw : "";
        // Checked before any trim: a trailing Return is refused, never quietly dropped.
        if (!typeableAtPrompt(given)) return Effect.succeed(refused(TERMINAL_TOOL_COPY.notTypeable));
        const command = given.trim();
        if (command.length > TERMINAL_TOOL_COMMAND_MAX) return Effect.succeed(refused(TERMINAL_TOOL_COPY.tooLong(TERMINAL_TOOL_COMMAND_MAX)));
        return opts.open({ projectId: turn.projectId, threadId: turn.threadId, ...START }).pipe(
          Effect.flatMap((info) =>
            (command === "" ? Effect.void : Effect.sleep(opts.promptDelayMs ?? PROMPT_DELAY_MS).pipe(Effect.andThen(opts.write(info.terminalId, command)), Effect.ignore)).pipe(
              Effect.as<TurnToolResult>({ text: TERMINAL_TOOL_COPY.opened(info.terminalId, command !== ""), isError: false }),
            ),
          ),
          Effect.orElseSucceed(() => refused(TERMINAL_TOOL_COPY.unavailable)),
        );
      },
    },
  ]),
});

export const terminalToolsProvider = (opts: TerminalToolsOptions) => (turn: TerminalToolsTurn): ReadonlyArray<TurnToolServer> =>
  terminalToolsAllowedFor(turn) ? [terminalToolServer(opts, turn)] : [];
