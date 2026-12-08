import {
  type ConfiguredMcpServer,
  type ManagedMcpServer,
  type ManagedMcpServerInput,
  type McpConfigSource,
  type McpPair,
  type McpServersList,
  type McpShareProposal,
  type McpTransport,
  mcpInputProblem,
} from "@aftermath/contracts";
import { GlobeIcon, type LucideIcon, PlugIcon, PlusIcon, RadioIcon, SquareTerminalIcon, XIcon } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Field, SettingRow } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { ListItem } from "@/components/ui/list-item";
import { Section } from "@/components/ui/section";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { StatusBadge, StatusDot, type StatusTone } from "@/components/ui/status";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { call } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { RowNote } from "./row-note";

/*
 * Settings › MCP servers, per project (decisions 2026-12-06 §MCP Apps). The servers the agent's CLI
 * already reads are listed read-only; servers added here are Aftermath's, their secret values kept
 * in the Keychain: this page sends a typed value once and is never told one back (a secret shows
 * its key and whether a value is stored). "Share with repo" shows the whole new `.mcp.json` first.
 */

const SOURCE_LABEL: Record<McpConfigSource, string> = {
  "user-project": "Your Claude config (this project)",
  repo: "Repo .mcp.json",
  user: "Your Claude config",
};
const CONFIGURED_NOTE = "Found in your Claude config and the repo's .mcp.json. Change them there.";
const MANAGED_NOTE =
  "Servers you add here run on your own chats in this project. Values marked secret are kept in the macOS Keychain.";
const NOT_KEPT_NOTE = "This server has no Keychain: secret values last until it stops.";
const NONE_CONFIGURED = "No servers in your Claude config or .mcp.json for this project.";
const NONE_MANAGED = "No servers added here yet";
const NONE_MANAGED_HINT = "Add one to run it on your own chats in this project.";
const SECRET_KEEP_HINT = "Stored in the Keychain. Leave empty to keep it.";
const FAILED = "Could not reach Aftermath. Try again.";

/** Each transport's mark: a command on this Mac, or a server at a URL. */
type AnyTransport = ConfiguredMcpServer["transport"];
const TRANSPORT_ICON: Record<AnyTransport, LucideIcon> = { stdio: SquareTerminalIcon, http: GlobeIcon, sse: RadioIcon, other: PlugIcon };
const TRANSPORT_LABEL: Record<AnyTransport, string> = { stdio: "Command", http: "HTTP", sse: "SSE", other: "Other transport" };

/** The CLI's status words (`mcp-servers.ts`) as a lamp. */
const statusTone = (status: string): StatusTone =>
  status === "connected" ? "success" : status === "failed" ? "danger" : status === "needs-auth" ? "warning" : status === "pending" ? "running" : "neutral";

const errorText = (error: { readonly _tag: string; readonly message?: string }): string =>
  error.message !== undefined && (error._tag === "McpServerInvalid" || error._tag === "McpShareFailed") ? error.message : FAILED;

interface PairDraft {
  readonly key: string;
  readonly value: string;
  readonly secret: boolean;
  /** A secret already stored for this key (the server's copy). */
  readonly stored: boolean;
}

interface Draft {
  readonly id: string | undefined;
  readonly name: string;
  readonly transport: McpTransport;
  readonly command: string;
  readonly args: string;
  readonly url: string;
  readonly env: ReadonlyArray<PairDraft>;
  readonly headers: ReadonlyArray<PairDraft>;
}

const EMPTY_DRAFT: Draft = { id: undefined, name: "", transport: "stdio", command: "", args: "", url: "", env: [], headers: [] };

const pairDrafts = (pairs: ReadonlyArray<McpPair>): PairDraft[] =>
  pairs.map((p) => ({ key: p.key, value: p.value ?? "", secret: p.secret, stored: p.secret && p.set }));

const draftOf = (s: ManagedMcpServer): Draft => ({
  id: s.id,
  name: s.name,
  transport: s.transport,
  command: s.command,
  args: s.args.join("\n"),
  url: s.url,
  env: pairDrafts(s.env),
  headers: pairDrafts(s.headers),
});

/** A stored secret left empty is kept (no `value`); anything typed is sent once. */
const pairInputs = (pairs: ReadonlyArray<PairDraft>) =>
  pairs
    .filter((p) => p.key.trim() !== "")
    .map((p) => {
      const key = p.key.trim();
      if (p.secret && p.value === "" && p.stored) return { key, secret: true };
      return { key, secret: p.secret, value: p.value };
    });

const inputOf = (d: Draft): ManagedMcpServerInput => ({
  name: d.name.trim(),
  transport: d.transport,
  command: d.command,
  args: d.args
    .split("\n")
    .map((a) => a.trim())
    .filter((a) => a !== ""),
  url: d.url,
  env: pairInputs(d.env),
  headers: pairInputs(d.headers),
});

/** Settings › MCP servers. */
export function McpServersSection() {
  const workspace = useWorkspace();
  const projects = workspace?.projects.map((e) => e.project) ?? [];
  const [chosen, setChosen] = useState<string | undefined>(undefined);
  const projectId = projects.some((p) => p.id === chosen) ? chosen : projects[0]?.id;
  const [list, setList] = useState<McpServersList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [share, setShare] = useState<{ readonly server: ManagedMcpServer; readonly proposal: McpShareProposal } | null>(null);

  const refresh = useCallback(() => {
    if (projectId === undefined) return;
    void call((c) => c.ListMcpServers({ projectId })).then((r) => {
      if (r.ok) setList(r.value);
      else setError(FAILED);
    });
  }, [projectId]);

  useEffect(() => {
    setList(null);
    setDraft(null);
    setError(null);
    refresh();
  }, [refresh]);

  if (projectId === undefined) {
    return <EmptyState icon={PlugIcon} title="No project yet" description="Add a project to manage its MCP servers." />;
  }

  const save = (d: Draft): void => {
    const input = inputOf(d);
    const problem = mcpInputProblem(input);
    if (problem !== null) {
      setError(problem);
      return;
    }
    setError(null);
    void call((c) => c.SaveMcpServer({ projectId, ...(d.id === undefined ? {} : { id: d.id }), server: input })).then((r) => {
      if (!r.ok) {
        setError(errorText(r.error));
        return;
      }
      setDraft(null);
      refresh();
    });
  };
  const setEnabled = (id: string, enabled: boolean): void => {
    void call((c) => c.SetMcpServerEnabled({ projectId, id, enabled })).then((r) => (r.ok ? refresh() : setError(FAILED)));
  };
  const remove = (id: string): void => {
    void call((c) => c.RemoveMcpServer({ projectId, id })).then((r) => (r.ok ? refresh() : setError(FAILED)));
  };
  const previewShare = (server: ManagedMcpServer): void => {
    setError(null);
    void call((c) => c.PreviewMcpShare({ projectId, id: server.id })).then((r) => {
      if (r.ok) setShare({ server, proposal: r.value });
      else setError(errorText(r.error));
    });
  };
  const confirmShare = (): void => {
    if (share === null) return;
    void call((c) => c.ShareMcpServer({ projectId, id: share.server.id, content: share.proposal.content })).then((r) => {
      setShare(null);
      if (!r.ok) setError(errorText(r.error));
      refresh();
    });
  };
  const closeForm = (): void => {
    setDraft(null);
    setError(null);
  };
  const errorNote =
    error === null ? null : (
      <RowNote data-testid="settings-error" tone="danger" className="px-0">
        {error}
      </RowNote>
    );

  return (
    <>
      {projects.length > 1 ? (
        <Section title="Project">
          <SettingRow label="Servers of" hint="Each project has its own list.">
            <Select value={projectId} onValueChange={setChosen}>
              <SelectTrigger data-testid="mcp-project" aria-label="Project" size="sm" className="w-56 shrink-0">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {projects.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>
        </Section>
      ) : null}
      <Section
        data-testid="mcp-managed"
        title="Added in Aftermath"
        description={list !== null && !list.secretsKept ? `${MANAGED_NOTE} ${NOT_KEPT_NOTE}` : MANAGED_NOTE}
        actions={
          list === null ? undefined : (
            <Button data-testid="mcp-add" variant="default" size="sm" onClick={() => setDraft(EMPTY_DRAFT)}>
              <Icon icon={PlusIcon} size="sm" />
              Add server
            </Button>
          )
        }
      >
        {list === null ? (
          <RowNote>Loading…</RowNote>
        ) : list.managed.length === 0 ? (
          <EmptyState icon={PlugIcon} title={NONE_MANAGED} description={NONE_MANAGED_HINT} className="py-6" />
        ) : (
          list.managed.map((s) => (
            <ManagedRow
              key={s.id}
              server={s}
              onEdit={() => {
                setError(null);
                setDraft(draftOf(s));
              }}
              onEnabled={(on) => setEnabled(s.id, on)}
              onRemove={() => remove(s.id)}
              onShare={() => previewShare(s)}
            />
          ))
        )}
        {draft === null && error !== null ? <div className="px-4">{errorNote}</div> : null}
      </Section>
      <Section data-testid="mcp-configured" title="From your Claude config and .mcp.json" description={CONFIGURED_NOTE}>
        {list === null ? (
          <RowNote>Loading…</RowNote>
        ) : list.configured.length === 0 ? (
          <RowNote>{NONE_CONFIGURED}</RowNote>
        ) : (
          list.configured.map((s) => <ConfiguredRow key={`${s.source}:${s.name}`} server={s} />)
        )}
      </Section>
      <ServerSheet draft={draft} onChange={setDraft} onSave={save} onCancel={closeForm} error={errorNote} />
      <ShareDialog share={share} onCancel={() => setShare(null)} onConfirm={confirmShare} />
    </>
  );
}

/** A transport's icon. */
function TransportIcon({ transport }: { readonly transport: AnyTransport }) {
  return <Icon icon={TRANSPORT_ICON[transport]} size="md" label={TRANSPORT_LABEL[transport]} />;
}

/** What a chat saw of the server: its status as a lamp and word, and the tools that have a view. */
function Seen({ status, viewTools }: { readonly status: string | undefined; readonly viewTools: ReadonlyArray<string> }) {
  return (
    <>
      {viewTools.length === 0 ? null : (
        <span data-testid="mcp-view-tools" className="text-ui-sm text-text-muted">
          Views: {viewTools.join(", ")}
        </span>
      )}
      {status === undefined ? null : (
        <span className="flex items-center gap-1.5 text-ui-sm text-text-muted">
          <StatusDot tone={statusTone(status)} />
          <span data-testid="mcp-status">{status}</span>
        </span>
      )}
    </>
  );
}

function ConfiguredRow({ server }: { readonly server: ConfiguredMcpServer }) {
  return (
    <ListItem
      data-testid="mcp-configured-row"
      data-name={server.name}
      className="rounded-none px-4 py-2.5"
      icon={<TransportIcon transport={server.transport} />}
      title={<span className="font-mono">{server.name}</span>}
      meta={
        <>
          <span data-testid="mcp-source">{SOURCE_LABEL[server.source]}</span>
          {" · "}
          <span data-testid="mcp-transport">{server.transport}</span>
          {server.overridden ? " · Replaced by the server added in Aftermath" : null}
        </>
      }
      trailing={<Seen status={server.status} viewTools={server.viewTools} />}
    />
  );
}

function PairList({ kind, pairs }: { readonly kind: string; readonly pairs: ReadonlyArray<McpPair> }) {
  if (pairs.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-0.5">
      {pairs.map((p) => (
        <span key={p.key} data-testid="mcp-pair" data-key={p.key} className="font-mono text-ui-sm text-text-muted">
          {kind} {p.key}
          {p.secret ? (p.set ? " · secret (Keychain)" : " · secret, not set") : `=${p.value ?? ""}`}
        </span>
      ))}
    </div>
  );
}

function ManagedRow({
  server,
  onEdit,
  onEnabled,
  onRemove,
  onShare,
}: {
  readonly server: ManagedMcpServer;
  readonly onEdit: () => void;
  readonly onEnabled: (on: boolean) => void;
  readonly onRemove: () => void;
  readonly onShare: () => void;
}) {
  const target = server.transport === "stdio" ? [server.command, ...server.args].join(" ") : server.url;
  return (
    <div data-testid="mcp-managed-row" data-name={server.name} className="flex flex-col gap-2 px-4 py-3">
      <ListItem
        className="p-0"
        icon={<TransportIcon transport={server.transport} />}
        title={
          <span className="flex items-center gap-2">
            <span className="font-mono">{server.name}</span>
            <span data-testid="mcp-transport" className="text-ui-sm text-text-muted">
              {server.transport}
            </span>
            {server.inRepo ? <StatusBadge tone="info">in .mcp.json</StatusBadge> : null}
          </span>
        }
        meta={<span className="font-mono">{target}</span>}
        trailing={
          <>
            <Seen status={server.status} viewTools={server.viewTools} />
            <Switch
              data-testid="mcp-enabled"
              data-checked={server.enabled ? "true" : "false"}
              aria-label={`Use ${server.name}`}
              checked={server.enabled}
              onCheckedChange={onEnabled}
            />
          </>
        }
      />
      <div className="flex flex-col gap-2 pl-7">
        <PairList kind="env" pairs={server.env} />
        <PairList kind="header" pairs={server.headers} />
        <div className="flex flex-wrap gap-2">
          <Button data-testid="mcp-edit" variant="secondary" size="sm" onClick={onEdit}>
            Edit
          </Button>
          <Button data-testid="mcp-share" variant="secondary" size="sm" onClick={onShare}>
            Share with repo (.mcp.json)
          </Button>
          <Button data-testid="mcp-remove" variant="danger" size="sm" className="ml-auto" onClick={onRemove}>
            Remove
          </Button>
        </div>
      </div>
    </div>
  );
}

function PairsEditor({
  kind,
  pairs,
  onChange,
}: {
  readonly kind: "env" | "header";
  readonly pairs: ReadonlyArray<PairDraft>;
  readonly onChange: (next: PairDraft[]) => void;
}) {
  const set = (i: number, patch: Partial<PairDraft>) => onChange(pairs.map((p, j) => (j === i ? { ...p, ...patch } : p)));
  const title = kind === "env" ? "Environment variables" : "Headers";
  return (
    <div className="flex flex-col gap-2">
      <span className="text-ui-base font-medium text-text">{title}</span>
      {pairs.map((p, i) => (
        <div key={i} data-testid={`mcp-form-${kind}`} className="flex items-center gap-2">
          <Input
            aria-label={`${title}: name`}
            data-testid="mcp-pair-key"
            value={p.key}
            onChange={(e) => set(i, { key: e.target.value })}
            placeholder={kind === "env" ? "API_KEY" : "Authorization"}
            className="w-40 shrink-0 font-mono"
          />
          <Input
            aria-label={`${title}: value`}
            data-testid="mcp-pair-value"
            type={p.secret ? "password" : "text"}
            autoComplete="off"
            value={p.value}
            onChange={(e) => set(i, { value: e.target.value })}
            placeholder={p.secret && p.stored ? SECRET_KEEP_HINT : ""}
            className="min-w-0 flex-1 font-mono"
          />
          <label className="flex shrink-0 items-center gap-1.5 text-ui-sm text-text-muted">
            <input
              type="checkbox"
              data-testid="mcp-pair-secret"
              checked={p.secret}
              onChange={(e) => set(i, { secret: e.target.checked, stored: false })}
              className="size-icon-sm accent-tint"
            />
            Secret
          </label>
          <Button
            aria-label="Remove"
            data-testid="mcp-pair-remove"
            variant="ghost"
            size="icon-sm"
            onClick={() => onChange(pairs.filter((_, j) => j !== i))}
          >
            <Icon icon={XIcon} size="sm" />
          </Button>
        </div>
      ))}
      <div>
        <Button
          data-testid={`mcp-add-${kind}`}
          variant="secondary"
          size="sm"
          onClick={() => onChange([...pairs, { key: "", value: "", secret: true, stored: false }])}
        >
          <Icon icon={PlusIcon} size="sm" />
          {kind === "env" ? "Add variable" : "Add header"}
        </Button>
      </div>
    </div>
  );
}

/** The add/edit sheet: open while there is a draft. */
function ServerSheet({
  draft,
  onChange,
  onSave,
  onCancel,
  error,
}: {
  readonly draft: Draft | null;
  readonly onChange: (next: Draft) => void;
  readonly onSave: (d: Draft) => void;
  readonly onCancel: () => void;
  readonly error: ReactNode;
}) {
  return (
    <Dialog open={draft !== null} onOpenChange={(open) => (open ? undefined : onCancel())}>
      {draft === null ? null : (
        <DialogContent data-testid="mcp-form" className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{draft.id === undefined ? "Add server" : `Edit ${draft.name}`}</DialogTitle>
            <DialogDescription>{MANAGED_NOTE}</DialogDescription>
          </DialogHeader>
          <ServerForm draft={draft} onChange={onChange} />
          {error}
          <DialogFooter>
            <Button data-testid="mcp-form-cancel" variant="secondary" size="sm" onClick={onCancel}>
              Cancel
            </Button>
            <Button data-testid="mcp-form-save" variant="default" size="sm" onClick={() => onSave(draft)}>
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}

function ServerForm({ draft, onChange }: { readonly draft: Draft; readonly onChange: (next: Draft) => void }) {
  const set = (patch: Partial<Draft>) => onChange({ ...draft, ...patch });
  return (
    <div className="flex max-h-[60vh] flex-col gap-4 overflow-y-auto">
      <Field label="Name">
        <Input data-testid="mcp-form-name" value={draft.name} onChange={(e) => set({ name: e.target.value })} className="font-mono" />
      </Field>
      <div className="flex flex-col gap-1.5">
        <span id="mcp-form-transport-label" className="text-ui-base font-medium text-text">
          Transport
        </span>
        <SegmentedControl
          data-testid="mcp-form-transport"
          aria-labelledby="mcp-form-transport-label"
          value={draft.transport}
          onValueChange={(v) => set({ transport: v as McpTransport })}
        >
          {(["stdio", "http", "sse"] as const).map((t) => (
            <SegmentedControlItem key={t} value={t} data-testid={`mcp-form-transport-${t}`}>
              <Icon icon={TRANSPORT_ICON[t]} size="sm" />
              {t === "stdio" ? "stdio (a command)" : t}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
      </div>
      {draft.transport === "stdio" ? (
        <>
          <Field label="Command">
            <Input data-testid="mcp-form-command" value={draft.command} onChange={(e) => set({ command: e.target.value })} className="font-mono" />
          </Field>
          <Field label="Arguments, one per line">
            <Textarea
              data-testid="mcp-form-args"
              rows={2}
              spellCheck={false}
              value={draft.args}
              onChange={(e) => set({ args: e.target.value })}
              className="font-mono"
            />
          </Field>
          <PairsEditor kind="env" pairs={draft.env} onChange={(env) => set({ env })} />
        </>
      ) : (
        <>
          <Field label="URL">
            <Input data-testid="mcp-form-url" value={draft.url} onChange={(e) => set({ url: e.target.value })} className="font-mono" />
          </Field>
          <PairsEditor kind="header" pairs={draft.headers} onChange={(headers) => set({ headers })} />
        </>
      )}
    </div>
  );
}

function ShareDialog({
  share,
  onCancel,
  onConfirm,
}: {
  readonly share: { readonly server: ManagedMcpServer; readonly proposal: McpShareProposal } | null;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  return (
    <Dialog open={share !== null} onOpenChange={(open) => (open ? undefined : onCancel())}>
      {share === null ? null : (
        <DialogContent data-testid="mcp-share-dialog" className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Share {share.server.name} with the repo</DialogTitle>
            <DialogDescription>
              {share.proposal.replaces ? "Replaces its entry in" : "Adds it to"} {share.proposal.path} in the project folder. Everyone
              with the repo gets it.
              {share.proposal.placeholders.length === 0
                ? " It holds no secrets."
                : ` Secrets are written as placeholders: each teammate sets ${share.proposal.placeholders.join(", ")} in their environment.`}
            </DialogDescription>
          </DialogHeader>
          <pre
            data-testid="mcp-share-content"
            className="max-h-80 overflow-auto rounded-md border border-border bg-surface p-3 font-mono text-ui-sm text-text"
          >
            {share.proposal.content}
          </pre>
          <DialogFooter>
            <Button data-testid="mcp-share-cancel" variant="secondary" size="sm" onClick={onCancel}>
              Cancel
            </Button>
            <Button data-testid="mcp-share-confirm" variant="default" size="sm" onClick={onConfirm}>
              Write {share.proposal.path}
            </Button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}
