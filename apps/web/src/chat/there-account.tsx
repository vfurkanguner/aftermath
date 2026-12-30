import type { Account, AgentInfo, SignInAgent } from "@aftermath/contracts";
import { useCallback, useEffect, useMemo, useState } from "react";
import { call } from "@/data/connection";
import { setThreadAccount } from "@/data/store";
import { AgentSignInDialog, type AgentSignInTarget } from "@/machines/agent-sign-in-dialog";
import { ACCOUNT_BUSY_HINT, AccountPicker } from "./composer-under";
import { isSignInAgent } from "./draft-machine";
import { useThreadPlace } from "./thread-place";

/** Each account there has a login of its own; Antigravity has one for the whole machine. */
const hasMany = (agent: AgentInfo["id"]): agent is SignInAgent => isSignInAgent(agent) && agent !== "antigravity";

/**
 * The account of a thread that works on another machine: the ones signed in there, and one more. What
 * is signed in on this Mac says nothing about it.
 */
export function ThereAccountPicker({ threadId, agents, agent, running }: { readonly threadId: string; readonly agents: ReadonlyArray<AgentInfo>; readonly agent: AgentInfo["id"]; readonly running: boolean }) {
  const place = useThreadPlace(threadId);
  const [there, setThere] = useState<{ readonly accounts: ReadonlyArray<Account>; readonly accountId: string } | null>(null);
  const [switching, setSwitching] = useState(false);
  const [signingIn, setSigningIn] = useState<AgentSignInTarget | null>(null);
  const up = place?.state === "up";
  const read = useCallback(async () => {
    const r = await call((c) => c.ListThreadAccounts({ threadId, agent }));
    if (r.ok) setThere(r.value);
  }, [threadId, agent]);
  // Read again when its machine is reached: the last list shows until then.
  useEffect(() => void read(), [read, up]);
  const pick = async (accountId: string): Promise<void> => {
    setSwitching(true);
    if (await setThreadAccount(threadId, accountId)) await read();
    setSwitching(false);
  };
  const accounts = useMemo(() => there?.accounts.filter((a) => a.kind === agent) ?? [], [there, agent]);
  const { hostId, name } = place ?? {};
  const signIn = hostId === undefined || name === undefined || !hasMany(agent) ? undefined : (one: { readonly another: true } | { readonly account: string }) => setSigningIn({ hostId, machine: name, agent, ...one });
  if (there === null) return null;
  const current = accounts.find((a) => a.id === there.accountId);
  return (
    <>
      <AccountPicker
        accounts={accounts}
        agents={agents}
        agent={agent}
        current={current}
        disabled={running || switching}
        disabledHint={running ? ACCOUNT_BUSY_HINT : undefined}
        onChange={(id) => void pick(id)}
        onAdd={up && signIn !== undefined ? (what) => signIn(what === "sign-in" && current !== undefined ? { account: current.name } : { another: true }) : null}
      />
      <AgentSignInDialog
        target={signingIn}
        onClose={() => setSigningIn(null)}
        onDone={({ accountId }) => {
          setSigningIn(null);
          void (accountId === undefined ? read() : pick(accountId));
        }}
      />
    </>
  );
}
