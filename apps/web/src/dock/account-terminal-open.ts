import type { AccountTerminalAction, TerminalInfo } from "@aftermath/contracts";
import { call } from "@/data/connection";
import { clampCols, clampRows, closeTerminal } from "@/terminal/terminal-client";

/*
 * Opening an account terminal's PTY (`OpenAccountTerminal`). Single-flight per panel id, so a
 * StrictMode double mount never spawns two shells. Called once per user action: no retries (a
 * dropped socket ends as `disconnected` and the panel offers "Re-open"). Terminal input and
 * output are never logged.
 */

/** Panel titles; the panel's own title carries the action, so a restored panel knows its verb. */
export const ACCOUNT_TERMINAL_TITLE: Readonly<Record<AccountTerminalAction, string>> = {
  login: "Log in",
  logout: "Log out",
  install: "Install CLI",
  "login-code": "Log in with a code",
};

/** The action a panel with this title runs. */
export const actionOfTitle = (title: string | undefined): AccountTerminalAction =>
  title === ACCOUNT_TERMINAL_TITLE.logout
    ? "logout"
    : title === ACCOUNT_TERMINAL_TITLE.install
      ? "install"
      : title === ACCOUNT_TERMINAL_TITLE["login-code"]
        ? "login-code"
        : "login";

export type AccountOpenFailure =
  | "account-missing"
  | "account-invalid"
  | "limit"
  | "unavailable"
  | "disconnected"
  | "error";

export interface AccountOpenError {
  readonly _tag: "AccountOpenError";
  readonly reason: AccountOpenFailure;
}

export const isAccountOpenError = (v: TerminalInfo | AccountOpenError): v is AccountOpenError =>
  "_tag" in v && v._tag === "AccountOpenError";

const fail = (reason: AccountOpenFailure): AccountOpenError => ({
  _tag: "AccountOpenError",
  reason,
});

const tagOf = (e: unknown): string | null =>
  typeof e === "object" && e !== null && "_tag" in e ? String((e as { _tag: unknown })._tag) : null;

const toFailure = (error: unknown): AccountOpenError => {
  switch (tagOf(error)) {
    case "AccountNotFound":
      return fail("account-missing");
    case "AccountInvalid":
      return fail("account-invalid");
    case "TerminalUnavailable":
      return fail((error as { reason?: unknown }).reason === "limit" ? "limit" : "unavailable");
    case "Disconnected":
      return fail("disconnected");
    default:
      return fail("error");
  }
};

interface OpenEntry {
  readonly promise: Promise<TerminalInfo | AccountOpenError>;
  value: TerminalInfo | AccountOpenError | null;
  /** The panel was removed while the open was in flight: the PTY it gets is closed at once. */
  abandoned: boolean;
}

/** Opens by panel id, until the panel's params carry the terminal id or the panel is gone. */
const opening = new Map<string, OpenEntry>();
/** Panels whose open was asked for and has not started yet (or is the one in flight). */
const requested = new Map<string, { accountId: string; action: AccountTerminalAction }>();

/** The dock asks for a terminal in a freshly added panel. */
export const requestAccountOpen = (
  panelId: string,
  accountId: string,
  action: AccountTerminalAction,
): void => {
  requested.set(panelId, { accountId, action });
};

export const hasAccountOpenRequest = (panelId: string): boolean => requested.has(panelId);

export const openAccountPty = (
  panelId: string,
  accountId: string,
  action: AccountTerminalAction,
  cols: number,
  rows: number,
): Promise<TerminalInfo | AccountOpenError> => {
  const existing = opening.get(panelId);
  if (existing !== undefined) return existing.promise;
  let resolveOpen: (v: TerminalInfo | AccountOpenError) => void = () => undefined;
  const entry: OpenEntry = {
    promise: new Promise((resolve) => {
      resolveOpen = resolve;
    }),
    value: null,
    abandoned: false,
  };
  opening.set(panelId, entry);
  void call((c) =>
    c.OpenAccountTerminal({ accountId, action, cols: clampCols(cols), rows: clampRows(rows) }),
  ).then((result) => {
    const value = result.ok ? result.value : toFailure(result.error);
    entry.value = value;
    if (entry.abandoned) {
      opening.delete(panelId);
      if (!isAccountOpenError(value)) closeTerminal(value.terminalId);
    }
    resolveOpen(value);
  });
  return entry.promise;
};

/** The open has landed in the panel's params (or failed): a later mount attaches instead. */
export const forgetAccountOpen = (panelId: string): void => {
  opening.delete(panelId);
  requested.delete(panelId);
};

/**
 * The panel is gone: forget its open. A PTY that never reached the params is closed, now or when
 * its open answers.
 */
export const releaseAccountPanel = (panelId: string, terminalId: string | undefined): void => {
  requested.delete(panelId);
  const entry = opening.get(panelId);
  if (entry === undefined) return;
  if (entry.value === null) {
    entry.abandoned = true;
    return;
  }
  opening.delete(panelId);
  if (!isAccountOpenError(entry.value) && entry.value.terminalId !== terminalId) {
    closeTerminal(entry.value.terminalId);
  }
};

/** Diagnostics, counts only. */
export const accountTerminalDiagnostics = (): { opening: number; requested: number } => ({
  opening: opening.size,
  requested: requested.size,
});
