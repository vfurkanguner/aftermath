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
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { call } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { cn } from "@/lib/utils";
import { Section, Switch } from "./controls";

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
const NONE_MANAGED = "None yet.";
const SECRET_KEEP_HINT = "Stored in the Keychain. Leave empty to keep it.";
const FAILED = "Could not reach Aftermath. Try again.";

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
    return <p className="text-[13px] text-text-muted">Add a project to manage its MCP servers.</p>;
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

  return (
    <>
      {projects.length > 1 ? (
        <label className="flex items-center gap-2 text-[13px] text-text">
          <span className="text-text-muted">Project</span>
          <select
            data-testid="mcp-project"
            value={projectId}
            onChange={(e) => setChosen(e.target.value)}
            className="rounded-md border border-border bg-bg px-2 py-1 text-[13px] text-text outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <Section testId="mcp-configured" title="From your Claude config and .mcp.json" note={CONFIGURED_NOTE}>
        {list === null ? (
          <Empty>Loading…</Empty>
        ) : list.configured.length === 0 ? (
          <Empty>{NONE_CONFIGURED}</Empty>
        ) : (
          list.configured.map((s) => <ConfiguredRow key={`${s.source}:${s.name}`} server={s} />)
        )}
      </Section>
      <Section
        testId="mcp-managed"
        title="Added in Aftermath"
        note={list !== null && !list.secretsKept ? `${MANAGED_NOTE} ${NOT_KEPT_NOTE}` : MANAGED_NOTE}
      >
        {list === null ? (
          <Empty>Loading…</Empty>
        ) : (
          <>
            {list.managed.length === 0 && draft === null ? <Empty>{NONE_MANAGED}</Empty> : null}
            {list.managed.map((s) =>
              draft?.id === s.id ? (
                <ServerForm key={s.id} draft={draft} onChange={setDraft} onSave={save} onCancel={() => setDraft(null)} />
              ) : (
                <ManagedRow
                  key={s.id}
                  server={s}
                  onEdit={() => setDraft(draftOf(s))}
                  onEnabled={(on) => setEnabled(s.id, on)}
                  onRemove={() => remove(s.id)}
                  onShare={() => previewShare(s)}
                />
              ),
            )}
            {draft !== null && draft.id === undefined ? (
              <ServerForm draft={draft} onChange={setDraft} onSave={save} onCancel={() => setDraft(null)} />
            ) : null}
            {draft === null ? (
              <div className="px-4 py-2.5">
                <SmallButton testId="mcp-add" onClick={() => setDraft(EMPTY_DRAFT)}>
                  Add server
                </SmallButton>
              </div>
            ) : null}
          </>
        )}
      </Section>
      {error === null ? null : (
        <div data-testid="settings-error" role="alert" className="text-xs text-danger">
          {error}
        </div>
      )}
      <ShareDialog share={share} onCancel={() => setShare(null)} onConfirm={confirmShare} />
    </>
  );
}

function Empty({ children }: { readonly children: ReactNode }) {
  return <div className="px-4 py-2.5 text-[13px] text-text-muted">{children}</div>;
}

function SmallButton({
  testId,
  onClick,
  children,
  danger,
  disabled,
}: {
  readonly testId: string;
  readonly onClick: () => void;
  readonly children: ReactNode;
  readonly danger?: boolean;
  readonly disabled?: boolean;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "rounded-md border border-border px-2.5 py-1 text-xs hover:bg-surface-2 disabled:opacity-50",
        danger === true ? "text-danger" : "text-text",
      )}
    >
      {children}
    </button>
  );
}

function Seen({ status, viewTools }: { readonly status: string | undefined; readonly viewTools: ReadonlyArray<string> }) {
  return (
    <>
      {status === undefined ? null : (
        <span data-testid="mcp-status" className="text-xs text-text-muted">
          {status}
        </span>
      )}
      {viewTools.length === 0 ? null : (
        <span data-testid="mcp-view-tools" className="text-xs text-text-muted">
          Views: {viewTools.join(", ")}
        </span>
      )}
    </>
  );
}

function ConfiguredRow({ server }: { readonly server: ConfiguredMcpServer }) {
  return (
    <div data-testid="mcp-configured-row" data-name={server.name} className="flex flex-col gap-0.5 px-4 py-2.5">
      <div className="flex items-center gap-2">
        <span className="font-mono text-[13px] text-text">{server.name}</span>
        <span data-testid="mcp-source" className="text-xs text-text-muted">
          {SOURCE_LABEL[server.source]}
        </span>
        <span data-testid="mcp-transport" className="text-xs text-text-muted">
          {server.transport}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Seen status={server.status} viewTools={server.viewTools} />
        {server.overridden ? <span className="text-xs text-text-muted">Replaced by the server added in Aftermath</span> : null}
      </div>
    </div>
  );
}

function PairList({ kind, pairs }: { readonly kind: string; readonly pairs: ReadonlyArray<McpPair> }) {
  if (pairs.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-0.5">
      {pairs.map((p) => (
        <span key={p.key} data-testid="mcp-pair" data-key={p.key} className="font-mono text-xs text-text-muted">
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
    <div data-testid="mcp-managed-row" data-name={server.name} className="flex items-start justify-between gap-4 px-4 py-2.5">
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex items-center gap-2">
          <span className="font-mono text-[13px] text-text">{server.name}</span>
          <span data-testid="mcp-transport" className="text-xs text-text-muted">
            {server.transport}
          </span>
          {server.inRepo ? <span className="text-xs text-text-muted">in .mcp.json</span> : null}
        </div>
        <span className="truncate font-mono text-xs text-text-muted">{target}</span>
        <PairList kind="env" pairs={server.env} />
        <PairList kind="header" pairs={server.headers} />
        <div className="flex flex-wrap items-center gap-3">
          <Seen status={server.status} viewTools={server.viewTools} />
        </div>
        <div className="mt-1 flex gap-2">
          <SmallButton testId="mcp-edit" onClick={onEdit}>
            Edit
          </SmallButton>
          <SmallButton testId="mcp-share" onClick={onShare}>
            Share with repo (.mcp.json)
          </SmallButton>
          <SmallButton testId="mcp-remove" onClick={onRemove} danger>
            Remove
          </SmallButton>
        </div>
      </div>
      <Switch testId="mcp-enabled" label={`Use ${server.name}`} checked={server.enabled} onChange={onEnabled} />
    </div>
  );
}

const inputClass =
  "rounded-md border border-border bg-bg px-2 py-1 font-mono text-xs text-text outline-none focus-visible:ring-1 focus-visible:ring-ring";

function Field({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <label className="flex flex-col gap-0.5">
      <span className="text-xs text-text-muted">{label}</span>
      {children}
    </label>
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
    <div className="flex flex-col gap-1">
      <span className="text-xs text-text-muted">{title}</span>
      {pairs.map((p, i) => (
        <div key={i} data-testid={`mcp-form-${kind}`} className="flex items-center gap-2">
          <input
            aria-label={`${title}: name`}
            data-testid="mcp-pair-key"
            value={p.key}
            onChange={(e) => set(i, { key: e.target.value })}
            placeholder={kind === "env" ? "API_KEY" : "Authorization"}
            className={cn(inputClass, "w-40")}
          />
          <input
            aria-label={`${title}: value`}
            data-testid="mcp-pair-value"
            type={p.secret ? "password" : "text"}
            autoComplete="off"
            value={p.value}
            onChange={(e) => set(i, { value: e.target.value })}
            placeholder={p.secret && p.stored ? SECRET_KEEP_HINT : ""}
            className={cn(inputClass, "min-w-0 flex-1")}
          />
          <label className="flex items-center gap-1 text-xs text-text-muted">
            <input
              type="checkbox"
              data-testid="mcp-pair-secret"
              checked={p.secret}
              onChange={(e) => set(i, { secret: e.target.checked, stored: false })}
            />
            Secret
          </label>
          <button
            type="button"
            aria-label="Remove"
            data-testid="mcp-pair-remove"
            onClick={() => onChange(pairs.filter((_, j) => j !== i))}
            className="text-xs text-text-muted hover:text-text"
          >
            ✕
          </button>
        </div>
      ))}
      <div>
        <SmallButton
          testId={`mcp-add-${kind}`}
          onClick={() => onChange([...pairs, { key: "", value: "", secret: true, stored: false }])}
        >
          {kind === "env" ? "Add variable" : "Add header"}
        </SmallButton>
      </div>
    </div>
  );
}

function ServerForm({
  draft,
  onChange,
  onSave,
  onCancel,
}: {
  readonly draft: Draft;
  readonly onChange: (next: Draft) => void;
  readonly onSave: (d: Draft) => void;
  readonly onCancel: () => void;
}) {
  const set = (patch: Partial<Draft>) => onChange({ ...draft, ...patch });
  return (
    <div data-testid="mcp-form" className="flex flex-col gap-2 px-4 py-3">
      <div className="flex gap-2">
        <Field label="Name">
          <input data-testid="mcp-form-name" value={draft.name} onChange={(e) => set({ name: e.target.value })} className={inputClass} />
        </Field>
        <Field label="Transport">
          <select
            data-testid="mcp-form-transport"
            value={draft.transport}
            onChange={(e) => set({ transport: e.target.value as McpTransport })}
            className={inputClass}
          >
            <option value="stdio">stdio (a command)</option>
            <option value="http">http</option>
            <option value="sse">sse</option>
          </select>
        </Field>
      </div>
      {draft.transport === "stdio" ? (
        <>
          <Field label="Command">
            <input data-testid="mcp-form-command" value={draft.command} onChange={(e) => set({ command: e.target.value })} className={inputClass} />
          </Field>
          <Field label="Arguments, one per line">
            <textarea
              data-testid="mcp-form-args"
              rows={2}
              spellCheck={false}
              value={draft.args}
              onChange={(e) => set({ args: e.target.value })}
              className={inputClass}
            />
          </Field>
          <PairsEditor kind="env" pairs={draft.env} onChange={(env) => set({ env })} />
        </>
      ) : (
        <>
          <Field label="URL">
            <input data-testid="mcp-form-url" value={draft.url} onChange={(e) => set({ url: e.target.value })} className={inputClass} />
          </Field>
          <PairsEditor kind="header" pairs={draft.headers} onChange={(headers) => set({ headers })} />
        </>
      )}
      <div className="flex justify-end gap-2">
        <SmallButton testId="mcp-form-cancel" onClick={onCancel}>
          Cancel
        </SmallButton>
        <SmallButton testId="mcp-form-save" onClick={() => onSave(draft)}>
          Save
        </SmallButton>
      </div>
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
            className="max-h-80 overflow-auto rounded-md border border-border bg-surface p-3 font-mono text-xs text-text"
          >
            {share.proposal.content}
          </pre>
          <DialogFooter>
            <SmallButton testId="mcp-share-cancel" onClick={onCancel}>
              Cancel
            </SmallButton>
            <SmallButton testId="mcp-share-confirm" onClick={onConfirm}>
              Write {share.proposal.path}
            </SmallButton>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}
