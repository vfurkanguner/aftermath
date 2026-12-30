import { type ForgeAccount, type ForgeAccounts, type ForgeKind, FORGE_NAMES, FORGES, type GithubState } from "@aftermath/contracts";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { Section, SectionGroup } from "@/components/ui/section";
import { call } from "@/data/connection";
import { ConnectForgeDialog, type ForgeKindOrGithub, ForgeTile } from "./connect-forge";

/*
 * Settings › Accounts › Git accounts (Git-accounts): GitHub as the owner's `gh` has it, then every
 * connected account, and what can be connected. One row each; a token is never shown.
 */

const GITHUB: Readonly<Record<GithubState["state"], string>> = { ready: "", "signed-out": "Run gh auth login in a terminal", missing: "Needs the GitHub CLI" };
const BUTTON = "h-8 rounded-lg px-3 text-ui-base font-medium shadow-hairline";

function Row({ kind, name, line, children }: { readonly kind: ForgeKindOrGithub; readonly name: string; readonly line: string; readonly children?: ReactNode }) {
  return (
    <div data-testid="git-account-row" data-kind={kind} className="flex min-h-15 items-center gap-3.25 py-2 pr-2.5 pl-3.5">
      <ForgeTile kind={kind} name={name} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-ui-md font-semibold text-text">{name}</span>
        <span className="truncate text-ui-sm text-text-muted">{line}</span>
      </div>
      {children}
    </div>
  );
}

export function GitAccountsSection() {
  const [got, setGot] = useState<ForgeAccounts | null>(null);
  const [failed, setFailed] = useState(false);
  const [connecting, setConnecting] = useState<ForgeKind | null>(null);
  const read = useCallback(async () => {
    const r = await call((c) => c.ListForgeAccounts({}));
    setFailed(!r.ok);
    if (r.ok) setGot(r.value);
  }, []);
  useEffect(() => void read(), [read]);
  const remove = async (host: string): Promise<void> => {
    await call((c) => c.DisconnectForge({ host }));
    await read();
  };
  const menu = (a: ForgeAccount): ReactNode =>
    a.kind === "bitbucket" && a.via === "cli" ? null : (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button data-testid="git-account-menu" variant="quiet" size="icon-sm" aria-label={`${a.name} on ${a.host}`}>
            <Icon name="more" size="sm" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {a.kind === "bitbucket" ? null : (
            <DropdownMenuItem data-testid="git-account-another" onSelect={() => setConnecting(a.kind)}>
              Connect another server
            </DropdownMenuItem>
          )}
          {a.via === "cli" ? null : (
            <DropdownMenuItem data-testid="git-account-disconnect" variant="destructive" onSelect={() => void remove(a.host)}>
              Disconnect
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  return (
    <Section data-testid="settings-git-accounts" title="Git accounts" grouped={false}>
      {got === null ? (
        <p className="text-ui-sm text-text-muted">{failed ? "Could not read them. Open this page again." : "Loading accounts…"}</p>
      ) : (
        <SectionGroup className="divide-y divide-sidebar-line *:bg-none">
          <Row kind="github" name="GitHub" line={got.github.state === "ready" ? got.github.login : GITHUB[got.github.state]}>
            {got.github.state === "missing" ? (
              <Button asChild variant="outline" className={BUTTON}>
                <a href="https://cli.github.com" target="_blank" rel="noreferrer">
                  Get it
                </a>
              </Button>
            ) : null}
          </Row>
          {FORGES.flatMap((kind) => {
            const mine = got.accounts.filter((a) => a.kind === kind);
            if (mine.length > 0)
              return mine.map((a) => (
                <Row key={a.host} kind={kind} name={a.name} line={`${a.login} · ${a.via === "cli" ? "signed in with glab" : a.host}`}>
                  {menu(a)}
                </Row>
              ));
            return [
              <Row key={kind} kind={kind} name={FORGE_NAMES[kind]} line="Not connected">
                <Button data-testid={`git-account-connect-${kind}`} variant="outline" className={BUTTON} onClick={() => setConnecting(kind)}>
                  Connect
                </Button>
              </Row>,
            ];
          })}
        </SectionGroup>
      )}
      {connecting === null ? null : <ConnectForgeDialog kind={connecting} onClose={() => setConnecting(null)} onConnected={() => void read()} />}
    </Section>
  );
}
