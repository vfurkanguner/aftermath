import type { AccountTerminalAction } from "@aftermath/contracts";

/*
 * Phase 9 panel openers. Task 0 creates them as no-op placeholders so the composer, chat header
 * and card UI can call them before the Settings and account-terminal panels exist; Task 7 fills
 * them in.
 */

/** Opens (or focuses) the singleton Settings panel. Placeholder: does nothing yet. */
export const openSettings = (): void => {};

/** Opens an account terminal running the agent's `auth <action>`. Placeholder: does nothing yet. */
export const openAccountTerminal = (_accountId: string, _action: AccountTerminalAction): void => {};
