import { OUTSIDE_KINDS, type OutsideActivity, type OutsideAgent, outsideConnectLine, type OutsideKind, outsideNameOf, type OutsidePermission, type OutsideRequest } from "@aftermath/contracts";
import { type ReactNode, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon, type IconName } from "@/components/ui/icon";
import { SectionGroup } from "@/components/ui/section";
import { Spinner } from "@/components/ui/spinner";
import { call } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { cn } from "@/lib/utils";
import { longAgo } from "@/shell/sidebar-details";
import { OutsideIcon } from "./outside-icon";
import { outsidePlace, useOutside } from "./outside-store";

export const PERMISSION_LABEL: Record<OutsidePermission, string> = { look: "Only look", ask: "Start work, ask me first", own: "Start work on its own" };
const PERMISSION_HINT: Record<OutsidePermission, string> = {
  look: "Read projects, threads and cards",
  ask: "Start threads and add cards. You approve risky steps.",
  own: "Same, without asking",
};
const FAILED = "That did not work. Try again.";
const PANEL = "gap-0 rounded-dialog border-sidebar-line p-6 sm:max-w-115";

type Reach = Pick<OutsideAgent, "permission" | "projectIds">;

function Heading({ kind, title, hint }: { readonly kind?: OutsideKind; readonly title: string; readonly hint?: string }) {
  return (
    <DialogHeader className="mb-4 gap-1.5 text-left">
      <DialogTitle className="flex items-center gap-2.5 leading-6">
        {kind === undefined ? null : <OutsideIcon kind={kind} size="lg" />}
        {title}
      </DialogTitle>
      {hint === undefined ? null : <DialogDescription>{hint}</DialogDescription>}
    </DialogHeader>
  );
}

/** How far an agent may go, and in which projects. */
function ReachPicker({ reach, onChange }: { readonly reach: Reach; readonly onChange: (next: Reach) => void }) {
  const projects = (useWorkspace()?.projects ?? []).map((e) => e.project).filter((p) => p.archivedAt === undefined);
  const { permission, projectIds } = reach;
  const names = projects.filter((p) => projectIds?.includes(p.id)).map((p) => p.name);
  const chosen = projectIds === null ? "All projects" : names.length === 0 ? "No projects" : names.length <= 2 ? names.join(", ") : `${names.length} projects`;
  return (
    <>
      <SectionGroup role="radiogroup" aria-label="What it may do">
        {(["look", "ask", "own"] as const).map((p) => (
          <label key={p} data-testid={`outside-permission-${p}`} data-checked={p === permission} className="flex min-h-14 cursor-pointer items-center gap-3 px-3.5 py-2.5">
            <input type="radio" name="outside-permission" checked={p === permission} onChange={() => onChange({ permission: p, projectIds })} className="peer sr-only" />
            <span
              aria-hidden="true"
              className={cn("size-4.25 shrink-0 rounded-full border-text peer-focus-visible:ring-3 peer-focus-visible:ring-ring/50", p === permission ? "border-5" : "border-2 border-text-muted")}
            />
            <span className="flex flex-col gap-0.5">
              <span className="text-ui-base font-medium text-text">{PERMISSION_LABEL[p]}</span>
              <span className="text-ui-sm text-text-muted">{PERMISSION_HINT[p]}</span>
            </span>
          </label>
        ))}
      </SectionGroup>
      <div className="mt-3 flex items-center justify-between text-ui-base text-text">
        Projects
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button data-testid="outside-projects" variant="ghost" size="sm" aria-label={`Projects: ${chosen}`}>
              <span className="max-w-56 truncate">{chosen}</span>
              <Icon name="chevronUpDown" size="sm" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuCheckboxItem checked={projectIds === null} onSelect={(e) => e.preventDefault()} onCheckedChange={(on) => onChange({ permission, projectIds: on ? null : [] })}>
              All projects
            </DropdownMenuCheckboxItem>
            <DropdownMenuSeparator />
            {projects.map((p) => (
              <DropdownMenuCheckboxItem
                key={p.id}
                checked={projectIds?.includes(p.id) ?? false}
                onSelect={(e) => e.preventDefault()}
                onCheckedChange={(on) => onChange({ permission, projectIds: on ? [...(projectIds ?? []), p.id] : (projectIds ?? []).filter((id) => id !== p.id) })}
              >
                {p.name}
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </>
  );
}

const Failed = ({ show }: { readonly show: boolean }) => (show ? <p role="alert" className="mt-3 text-ui-sm text-status-danger">{FAILED}</p> : null);

/** An agent wants in: how far it may go, then yes or no. */
export function ApproveOutsideDialog({ request, onLater }: { readonly request: OutsideRequest; readonly onLater: () => void }) {
  const [reach, setReach] = useState<Reach>(request);
  const [failed, setFailed] = useState(false);
  const answer = (allow: boolean): void => {
    setFailed(false);
    void call((c) => c.AnswerOutsideRequest({ id: request.id, allow, permission: reach.permission, projectIds: reach.projectIds })).then((r) => setFailed(!r.ok));
  };
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onLater())}>
      <DialogContent data-testid="outside-approve" showCloseButton={false} className={PANEL}>
        <Heading kind={request.kind} title={`${request.kind === "terminal" ? "Your terminal" : request.name} wants to connect`} hint={outsidePlace(request.kind)} />
        <ReachPicker reach={reach} onChange={setReach} />
        <Failed show={failed} />
        <DialogFooter className="mt-5">
          <Button data-testid="outside-deny" variant="quiet" size="sm" onClick={() => answer(false)}>
            Don’t allow
          </Button>
          <Button data-testid="outside-allow" size="sm" disabled={reach.projectIds?.length === 0} onClick={() => answer(true)}>
            Allow
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const ACTIVITY_ICON: Record<OutsideActivity["kind"], IconName> = { thread: "chatCircle", message: "chatCircle", card: "board", refused: "deny" };
const activityWords = (a: OutsideActivity): string => {
  switch (a.kind) {
    case "thread":
      return `Started “${a.about}”`;
    case "message":
      return `Wrote in “${a.about}”`;
    case "card":
      return `Added ${a.count === 1 ? "a card" : `${a.count} cards`} to ${a.about}`;
    case "refused":
      return `Asked to ${a.about}, you said no`;
  }
};
const LATELY_SHOWN = 5;

/** One agent: what it may do, what it did, and the way out. */
export function OutsideAgentDialog({ agent, onDisconnect, onClose }: { readonly agent: OutsideAgent; readonly onDisconnect: () => void; readonly onClose: () => void }) {
  const [failed, setFailed] = useState(false);
  const save = (next: Reach): void => {
    setFailed(false);
    void call((c) => c.UpdateOutsideAgent({ id: agent.id, permission: next.permission, projectIds: next.projectIds })).then((r) => setFailed(!r.ok));
  };
  const since = new Date(agent.connectedAt).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  const now = Date.now();
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent data-testid="outside-agent" showCloseButton={false} className={PANEL}>
        <Heading kind={agent.kind} title={agent.name} hint={`On this Mac, connected ${since}`} />
        <ReachPicker reach={agent} onChange={save} />
        {agent.lately.length === 0 ? null : (
          <>
            <h3 className="mt-5 mb-2 text-ui-base font-semibold text-text">Lately</h3>
            <SectionGroup data-testid="outside-lately">
              {agent.lately.slice(0, LATELY_SHOWN).map((a) => (
                <div key={`${a.at}-${a.about}`} className="flex min-h-10.5 items-center gap-2.5 px-3 py-1.5 text-ui-base text-text">
                  <Icon name={ACTIVITY_ICON[a.kind]} size="sm" aria-hidden="true" className="shrink-0 text-text-muted" />
                  <span className="min-w-0 flex-1 truncate" title={activityWords(a)}>
                    {activityWords(a)}
                  </span>
                  <span className="shrink-0 text-ui-sm text-text-muted">{longAgo(new Date(a.at).toISOString(), now)}</span>
                </div>
              ))}
            </SectionGroup>
          </>
        )}
        <Failed show={failed} />
        <DialogFooter className="mt-5 sm:justify-between">
          <Button data-testid="outside-disconnect" variant="quiet" size="sm" className="text-status-danger hover:text-status-danger" onClick={onDisconnect}>
            Disconnect
          </Button>
          <Button size="sm" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function DisconnectOutsideDialog({ agent, onClose }: { readonly agent: OutsideAgent; readonly onClose: () => void }) {
  const [failed, setFailed] = useState(false);
  const disconnect = (): void => void call((c) => c.DisconnectOutsideAgent({ id: agent.id })).then((r) => (r.ok ? onClose() : setFailed(true)));
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent data-testid="outside-disconnect-confirm" showCloseButton={false} className={cn(PANEL, "sm:max-w-105")}>
        <Heading title={`Disconnect ${agent.name}?`} hint="It can’t use Aftermath any more. Threads it started stay." />
        <Failed show={failed} />
        <DialogFooter className="mt-1">
          <Button variant="quiet" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button data-testid="outside-disconnect-yes" variant="destructive" size="sm" onClick={disconnect}>
            Disconnect
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const COPIED_MS = 1_500;
export function CopyButton({ text, label = "Copy", testId }: { readonly text: string; readonly label?: string; readonly testId?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <Button data-testid={testId} variant="chip" size="compact" onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied(true))}>
      <Icon name={copied ? "check" : "copy"} size="sm" aria-hidden="true" />
      <span aria-live="polite">{copied ? "Copied" : label}</span>
    </Button>
  );
}
/** A line to paste, in the terminal's letters. */
export function CopyLine({ text, action = text, testId }: { readonly text: string; readonly action?: string; readonly testId: string }) {
  return (
    <SectionGroup className="flex-row items-center gap-3 py-2.5 pr-2 pl-3.5">
      <code data-testid={testId} className="min-w-0 flex-1 font-mono text-ui-sm leading-5 break-words text-text">
        {text}
      </code>
      <CopyButton text={action} testId={`${testId}-copy`} />
    </SectionGroup>
  );
}

const NAMES: Record<OutsideKind, string> = { "claude-code": "Claude Code", codex: "Codex", cursor: "Cursor", terminal: "Terminal", other: "Another app" };
const howTo = (kind: OutsideKind): string =>
  kind === "cursor" ? "Add this address in Cursor, Settings › MCP." : kind === "other" ? "Add this address where the app lists its MCP servers." : "Paste this in your terminal.";
const NO_ANSWER_MS = 45_000;

/** Which agent, then the line that connects it. It closes by itself once the agent is in. */
export function ConnectOutsideDialog({ first, onClose }: { readonly first?: OutsideKind | undefined; readonly onClose: () => void }) {
  const { url, command, agents, requests } = useOutside();
  const [kind, setKind] = useState<OutsideKind | null>(first ?? null);
  const [opened] = useState(() => Date.now());
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (kind === null) return;
    const timer = setTimeout(() => setSlow(true), NO_ANSWER_MS);
    return () => clearTimeout(timer);
  }, [kind]);
  const connected = agents.some((a) => a.connectedAt >= opened);
  useEffect(() => {
    if (connected) onClose();
  }, [connected, onClose]);
  const kinds = OUTSIDE_KINDS.filter((k) => k !== "terminal" || command !== null);
  // The question about the agent takes its place.
  if (requests.length > 0 || url === null) return null;
  const name = kind === null ? "" : kind === "other" ? "the app" : kind === "terminal" ? "your terminal" : outsideNameOf(NAMES[kind]);
  const line = kind === null ? "" : (outsideConnectLine(kind, url, command) ?? url);
  let body: ReactNode;
  if (kind === null) {
    body = (
      <>
        <Heading title="Which agent?" />
        <div className="grid grid-cols-3 gap-2">
          {kinds.map((k) => (
            <button
              key={k}
              type="button"
              data-testid={`outside-kind-${k}`}
              onClick={() => setKind(k)}
              className="flex h-21 flex-col items-center justify-center gap-2 rounded-card border border-sidebar-line bg-surface text-ui-base font-medium text-text outline-none hover:bg-s3-fill focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <OutsideIcon kind={k} size="lg" />
              {NAMES[k]}
            </button>
          ))}
        </div>
      </>
    );
  } else {
    body = (
      <>
        <Heading kind={kind} title={`Connect ${name}`} hint={howTo(kind)} />
        <CopyLine text={line} testId="outside-line" />
        {slow ? (
          <SectionGroup data-testid="outside-no-answer" className="mt-3 flex-row items-center gap-3 px-3.5 py-2.5">
            <Icon name="warning" aria-hidden="true" className="shrink-0 text-status-warning" />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-ui-base font-medium text-text">{`${name.charAt(0).toUpperCase()}${name.slice(1)} has not connected yet`}</span>
              <span className="text-ui-sm text-text-muted">{kind === "claude-code" ? "In Claude Code, type /mcp and sign in to aftermath." : "Start it again after you add it."}</span>
            </span>
            <CopyButton text={line} label="Copy again" />
          </SectionGroup>
        ) : (
          <p data-testid="outside-waiting" role="status" className="mt-3.5 flex items-center gap-2.5 text-ui-base text-text-muted">
            <Spinner className="size-3.5" />
            Waiting for {name}
          </p>
        )}
      </>
    );
  }
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent data-testid="outside-connect" showCloseButton={false} {...(kind === null ? { "aria-describedby": undefined } : {})} className={PANEL}>
        {body}
        <DialogFooter className="mt-5">
          {kind === null ? null : (
            <Button variant="quiet" size="sm" onClick={() => setKind(null)}>
              Back
            </Button>
          )}
          <Button variant={kind === null ? "quiet" : "outline"} size="sm" onClick={onClose}>
            Cancel
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
