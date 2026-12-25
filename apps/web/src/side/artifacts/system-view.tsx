import { applySystemEdits, type Artifact, type DesignSystem, SYSTEM_EDITS_MAX, SYSTEM_KIND_NAMES, SYSTEM_TOKEN_KINDS, type SystemEdit, type SystemToken, type SystemTokenKind, systemDiff, systemValue, TWEAK_ID } from "@aftermath/contracts";
import { type FormEvent, type KeyboardEvent, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { call } from "@/data/connection";
import { frameSrc, SandboxedFrame } from "@/frames/sandboxed-frame";
import { cn } from "@/lib/utils";
import { ToolButton, TOOL_BAR } from "./canvas-tools";
import { type DocIo, useDoc } from "./doc-edits";
import { DocFrame } from "./doc-frame";
import { hexOf, pickedHex } from "./design-properties";

/*
 * A design system in the side panel: its page as a share shows it (values, components, rules) and,
 * beside it, its values and rules to change by hand. Designs that use it take the new values when
 * they are updated.
 */

const IO: DocIo<DesignSystem, SystemEdit> = {
  read: (id, version) => call((c) => c.GetDesignSystem({ id, version })),
  store: (id, edits) => call((c) => c.EditDesignSystem({ id, edits: [...edits] })),
  apply: applySystemEdits,
  diff: systemDiff,
  max: SYSTEM_EDITS_MAX,
};

function ValueRow({ token, onSet, onRemove }: { token: SystemToken; onSet: (value: string) => void; onRemove: () => void }) {
  const [typed, setTyped] = useState<string | null>(null);
  const store = (value: string | null): void => {
    setTyped(null);
    const next = value === null ? null : systemValue(value);
    if (next !== null && next !== token.value) onSet(next);
  };
  const hex = token.kind === "color" ? hexOf(typed ?? token.value) : null;
  return (
    <li data-testid="system-token" data-token={token.id} className="group flex flex-col gap-1">
      <span className="flex items-center gap-1">
        <label htmlFor={`token-${token.id}`} title={token.note} className="min-w-0 flex-1 truncate text-ui-sm text-text">
          {token.id}
        </label>
        <Button type="button" variant="ghost" size="icon-xs" aria-label={`Remove ${token.id}`} onClick={onRemove} className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100">
          <Icon name="close" />
        </Button>
      </span>
      <span className="flex items-center gap-1.5">
        {token.kind !== "color" ? null : (
          <input
            type="color"
            aria-label={`${token.id}, picked`}
            value={pickedHex(typed ?? token.value)}
            onChange={(e) => setTyped(e.target.value)}
            onBlur={() => store(typed)}
            className={cn("size-7 shrink-0 cursor-pointer appearance-none overflow-hidden rounded-md border border-border bg-transparent p-0 [&::-webkit-color-swatch]:border-0 [&::-webkit-color-swatch-wrapper]:p-0", hex === null && "opacity-40")}
          />
        )}
        <Input
          id={`token-${token.id}`}
          value={typed ?? token.value}
          aria-invalid={(typed !== null && systemValue(typed) === null) || undefined}
          onChange={(e) => setTyped(e.target.value)}
          onBlur={() => store(typed)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter") store(typed);
            else if (e.key === "Escape") setTyped(null);
          }}
          className="h-7 min-w-0 flex-1 px-2 font-mono text-ui-sm"
        />
      </span>
    </li>
  );
}

function NewValue({ taken, onAdd }: { taken: readonly string[]; onAdd: (token: SystemToken) => void }) {
  const [id, setId] = useState("");
  const [value, setValue] = useState("");
  const [kind, setKind] = useState<SystemTokenKind>("color");
  const name = id.trim().replace(/^--/, "");
  const ok = TWEAK_ID.test(name) && !taken.includes(name) && systemValue(value) !== null;
  const add = (e: FormEvent): void => {
    e.preventDefault();
    if (!ok) return;
    onAdd({ id: name, kind, value: value.trim() });
    setId("");
    setValue("");
  };
  return (
    <form onSubmit={add} className="flex flex-col gap-1.5 border-t border-border p-3">
      <h3 className="text-ui-sm font-medium text-text">New value</h3>
      <Select value={kind} onValueChange={(v) => setKind(SYSTEM_TOKEN_KINDS.find((k) => k === v) ?? "other")}>
        <SelectTrigger size="xs" aria-label="Kind" className="h-7 w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {SYSTEM_TOKEN_KINDS.map((k) => (
            <SelectItem key={k} value={k}>
              {SYSTEM_KIND_NAMES[k]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <span className="grid grid-cols-2 gap-1.5">
        <Input data-testid="system-new-name" aria-label="Name" placeholder="primary" value={id} onChange={(e) => setId(e.target.value)} className="h-7 px-2 text-ui-sm" />
        <Input data-testid="system-new-value" aria-label="Value" placeholder="Its CSS value" value={value} onChange={(e) => setValue(e.target.value)} className="h-7 px-2 font-mono text-ui-sm" />
      </span>
      <Button type="submit" variant="outline" size="xs" data-testid="system-add" disabled={!ok} className="self-end">
        Add
      </Button>
    </form>
  );
}

function Rules({ text, onSet }: { text: string; onSet: (rules: string) => void }) {
  const [typed, setTyped] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-1.5 border-t border-border p-3">
      <label htmlFor="system-rules" className="text-ui-sm font-medium text-text">
        Rules
      </label>
      <Textarea
        id="system-rules"
        value={typed ?? text}
        rows={6}
        placeholder="How it is used: tone, spacing, what to avoid."
        onChange={(e) => setTyped(e.target.value)}
        onBlur={() => {
          if (typed !== null && typed.trim() !== text) onSet(typed);
          setTyped(null);
        }}
        className="text-ui-sm"
      />
    </div>
  );
}

export function SystemView({ artifact, version, old, attempt }: { artifact: Artifact; version: number; old: boolean; attempt: number }) {
  const { doc, failed, edit, undo, redo } = useDoc(artifact, version, attempt, IO);
  const [open, setOpen] = useState(false);
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let stale = false;
    void call((c) => c.GrantArtifact({ id: artifact.id, version })).then((r) => {
      if (!stale && r.ok) setSrc(frameSrc(r.value.url));
    });
    return () => {
      stale = true;
    };
  }, [artifact.id, version, artifact.updatedMs, attempt]);
  const onKeyDown = (e: KeyboardEvent): void => {
    const box = e.target instanceof HTMLElement && e.target.matches("input, textarea");
    if (old || box || !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "z") return;
    e.preventDefault();
    if (e.shiftKey) redo();
    else undo();
  };
  return (
    <DocFrame loaded={doc !== null && src !== null} failed={failed}>
      <div onKeyDown={onKeyDown} className="flex min-h-0 flex-1 flex-col @3xl/design:flex-row">
        <div data-testid="system-page" className="relative min-h-0 min-w-0 flex-1">
          {src === null ? null : <SandboxedFrame key={src} testId="artifact-frame" src={src} title={artifact.title} height="100%" eager />}
          {old ? null : (
            <div role="toolbar" aria-label="Design system tools" className={TOOL_BAR}>
              <ToolButton label="Values and rules" icon="tweaks" on={open} testId="system-edit" onClick={() => setOpen((o) => !o)} />
            </div>
          )}
        </div>
        {!open || old || doc === null ? null : (
          <aside data-testid="system-values" aria-label="Values and rules" className="flex h-1/2 min-h-0 shrink-0 flex-col border-t border-border @3xl/design:h-auto @3xl/design:w-64 @3xl/design:border-t-0 @3xl/design:border-l">
            <header className="flex h-10 shrink-0 items-center gap-1 pr-1.5 pl-3">
              <h2 className="flex-1 text-ui-base font-medium text-text">Values and rules</h2>
              <Button type="button" variant="ghost" size="icon-xs" aria-label="Close Values and rules" onClick={() => setOpen(false)}>
                <Icon name="close" />
              </Button>
            </header>
            <div className="min-h-0 flex-1 overflow-y-auto">
              {SYSTEM_TOKEN_KINDS.map((kind) => {
                const tokens = doc.tokens.filter((t) => t.kind === kind);
                return tokens.length === 0 ? null : (
                  <section key={kind} className="border-t border-border p-3">
                    <h3 className="mb-1.5 text-ui-sm font-medium text-text">{SYSTEM_KIND_NAMES[kind]}</h3>
                    <ul className="flex flex-col gap-2">
                      {tokens.map((t) => (
                        <ValueRow key={t.id} token={t} onSet={(value) => edit([{ do: "token", token: { ...t, value } }])} onRemove={() => edit([{ do: "remove", ids: [t.id] }])} />
                      ))}
                    </ul>
                  </section>
                );
              })}
              <NewValue taken={[...doc.tokens, ...doc.components].map((t) => t.id)} onAdd={(token) => edit([{ do: "token", token }])} />
              <Rules text={doc.rules} onSet={(rules) => edit([{ do: "rules", rules }])} />
            </div>
          </aside>
        )}
      </div>
    </DocFrame>
  );
}
