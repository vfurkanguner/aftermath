import { accountLabel, type DockPanelParams, decodeDockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelHeaderProps } from "dockview-react";
import { KeyRoundIcon } from "lucide-react";
import { useAccounts } from "@/data/accounts";
import { useTerminalExited } from "@/terminal/terminal-client";
import { DockTab } from "./dock-tab";

const TITLE_FALLBACK = "Account";

/** An account terminal's dock tab: `Log in · <name>` or `Log out · <name>`; a muted dot once ended. */
export function AccountTerminalTab({ api, params }: IDockviewPanelHeaderProps<DockPanelParams>) {
  const p = decodeDockPanelParams(params);
  const accounts = useAccounts();
  const exited = useTerminalExited(api.id);
  const accountId = p?.kind === "account-terminal" ? p.accountId : undefined;
  const terminalId = p?.kind === "account-terminal" ? p.terminalId : undefined;
  const given = api.title;
  const verb = given !== undefined && given !== "" && given !== api.id ? given : TITLE_FALLBACK;
  const found = accounts?.find((a) => a.id === accountId);
  const name = found === undefined ? undefined : accountLabel(found);
  const title = name === undefined ? verb : `${verb} · ${name}`;

  return (
    <DockTab
      api={api}
      icon={KeyRoundIcon}
      title={title}
      attrs={{
        "data-kind": "account-terminal",
        "data-account-id": accountId,
        "data-terminal-id": terminalId,
      }}
      leading={
        exited ? (
          <span
            data-testid="dock-tab-exited"
            className="size-1.5 shrink-0 rounded-full bg-text-muted opacity-60"
          />
        ) : null
      }
    />
  );
}
