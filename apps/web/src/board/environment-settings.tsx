import type { ProjectEnvironment } from "@aftermath/contracts";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { actionErrorCopy } from "@/data/board";
import { call } from "@/data/connection";
import { type OpenSignal, useOpenSignal } from "./open-signal";
import {
  BYOK_ENV_NAME,
  ENVIRONMENT_COPY as COPY,
  type EnvironmentForm,
  type EnvRow,
  environmentErrorCopy,
  environmentPatch,
  formHint,
  isEmptyPatch,
  lastSetupView,
  newSecretHint,
  rowsOf,
  runtimeRowHints,
  varRowHints,
} from "./environment";

const FIELD_CLASS = "h-8 font-mono text-[12px] md:text-[12px]";
const LABEL_CLASS = "text-[12px] text-text";
const HINT_CLASS = "text-[11px] text-text-muted";

type Note = { readonly text: string; readonly alert: boolean } | null;

const formOf = (env: ProjectEnvironment): EnvironmentForm => ({
  setupScript: env.setupScript,
  runtimes: rowsOf(env.runtimes),
  vars: rowsOf(env.vars),
});

const errorText = (error: unknown, during: "save" | "run" = "save"): string =>
  environmentErrorCopy(error, during) ?? actionErrorCopy(error);

function NoteLine({ note, testId }: { note: Note; testId: string }) {
  if (note === null) return null;
  return (
    <p data-testid={testId} role={note.alert ? "alert" : "status"} className={`text-[12px] ${note.alert ? "text-danger" : "text-text-muted"}`}>
      {note.text}
    </p>
  );
}

/** Name/value rows with a Remove each and an Add below; each row's hint under it. */
function RowsEditor({
  rows,
  hints,
  disabled,
  testId,
  namePlaceholder,
  valuePlaceholder,
  addLabel,
  onChange,
}: {
  rows: ReadonlyArray<EnvRow>;
  hints: ReadonlyArray<string | null>;
  disabled: boolean;
  testId: string;
  namePlaceholder: string;
  valuePlaceholder: string;
  addLabel: string;
  onChange: (rows: EnvRow[]) => void;
}) {
  const edit = (i: number, patch: Partial<EnvRow>) => onChange(rows.map((row, j) => (j === i ? { ...row, ...patch } : row)));
  return (
    <div className="flex flex-col gap-1.5" data-testid={testId}>
      {rows.map((row, i) => {
        const hint = hints[i] ?? null;
        return (
          // Rows are edited in place and their names change as typed: the index is the stable key.
          <div key={i} className="flex flex-col gap-0.5" data-testid={`${testId}-row`}>
            <div className="flex items-center gap-1.5">
              <Input
                aria-label={namePlaceholder}
                data-testid={`${testId}-name`}
                className={`${FIELD_CLASS} w-2/5`}
                value={row.name}
                placeholder={namePlaceholder}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                aria-invalid={hint !== null}
                disabled={disabled}
                onChange={(e) => edit(i, { name: e.target.value })}
              />
              <Input
                aria-label={valuePlaceholder}
                data-testid={`${testId}-value`}
                className={`${FIELD_CLASS} flex-1`}
                value={row.value}
                placeholder={valuePlaceholder}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                disabled={disabled}
                onChange={(e) => edit(i, { value: e.target.value })}
              />
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={COPY.remove}
                data-testid={`${testId}-remove`}
                disabled={disabled}
                onClick={() => onChange(rows.filter((_, j) => j !== i))}
              >
                <Icon name="close" size="sm" aria-hidden="true" />
              </Button>
            </div>
            {hint === null ? null : (
              <span data-testid={`${testId}-hint`} className="text-[11px] text-danger">
                {hint}
              </span>
            )}
          </div>
        );
      })}
      <div>
        <Button
          type="button"
          size="xs"
          variant="secondary"
          data-testid={`${testId}-add`}
          disabled={disabled}
          onClick={() => onChange([...rows, { name: "", value: "" }])}
        >
          <Icon name="add" size="sm" aria-hidden="true" />
          {addLabel}
        </Button>
      </div>
    </div>
  );
}

/**
 * "Environment…" (cloud 3, project environments): the project's setup script, pinned runtimes and
 * variables (saved together with Save), its secrets (each set, replaced or removed at once; a value
 * is never shown, the server returns names only), and Run setup with the last result.
 */
export function EnvironmentSettings({ projectId, signal }: { projectId: string; signal: OpenSignal }) {
  const [open, setOpen] = useState(false);
  const [env, setEnv] = useState<ProjectEnvironment | null>(null);
  const [form, setForm] = useState<EnvironmentForm | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [running, setRunning] = useState(false);
  const [note, setNote] = useState<Note>(null);
  const [secretNote, setSecretNote] = useState<Note>(null);
  const [runNote, setRunNote] = useState<Note>(null);
  /** The secret being replaced and its new value. */
  const [replacing, setReplacing] = useState<{ readonly name: string; readonly value: string } | null>(null);
  const [newSecret, setNewSecret] = useState({ name: "", value: "" });
  const live = useRef(false);

  useEffect(() => {
    if (!open) return;
    live.current = true;
    setEnv(null);
    setForm(null);
    setLoadError(null);
    setNote(null);
    setSecretNote(null);
    setRunNote(null);
    setRunning(false);
    setReplacing(null);
    setNewSecret({ name: "", value: "" });
    void call((c) => c.GetEnvironment({ projectId })).then((r) => {
      if (!live.current) return;
      if (!r.ok) {
        setLoadError(environmentErrorCopy(r.error) ?? COPY.loadFailed);
        return;
      }
      setEnv(r.value);
      setForm(formOf(r.value));
    });
    return () => {
      live.current = false;
    };
  }, [open, projectId]);

  useOpenSignal(signal, () => setOpen(true));

  const secretNames = env?.secrets.map((s) => s.name) ?? [];
  const patch = env === null || form === null ? {} : environmentPatch(env, form);
  const dirty = !isEmptyPatch(patch);
  const hint = form === null ? null : formHint(form, secretNames);
  const loading = env === null || form === null;

  const save = async (): Promise<void> => {
    if (loading || !dirty || hint !== null) return;
    setBusy(true);
    const r = await call((c) => c.SetEnvironment({ projectId, ...patch }));
    setBusy(false);
    if (!live.current) return;
    if (!r.ok) {
      setNote({ text: errorText(r.error), alert: true });
      return;
    }
    setEnv(r.value);
    setForm(formOf(r.value));
    setNote({ text: COPY.saved, alert: false });
  };

  /** One secret set (a value) or removed (`null`), at once; the form's unsaved edits stay. */
  const patchSecret = async (name: string, value: string | null): Promise<boolean> => {
    setBusy(true);
    const r = await call((c) => c.SetEnvironment({ projectId, secrets: { [name]: value } }));
    setBusy(false);
    if (!live.current) return false;
    if (!r.ok) {
      setSecretNote({ text: errorText(r.error), alert: true });
      return false;
    }
    setEnv(r.value);
    setSecretNote({ text: value === null ? COPY.secretRemoved : COPY.secretSaved, alert: false });
    return true;
  };

  const runSetup = async (): Promise<void> => {
    setRunning(true);
    setRunNote(null);
    const r = await call((c) => c.RunSetup({ projectId }));
    if (!live.current) return;
    setRunning(false);
    if (!r.ok) {
      setRunNote({ text: errorText(r.error, "run"), alert: true });
      return;
    }
    // Only the run's part: the form's unsaved edits stay.
    setEnv((prev) => (prev === null ? r.value : { ...prev, lastSetup: r.value.lastSetup, setupRunning: r.value.setupRunning }));
  };

  const varNames = form === null ? [] : form.vars.map((row) => row.name.trim()).filter((n) => n !== "");
  const newHint = newSecret.name === "" && newSecret.value === "" ? null : newSecretHint(newSecret.name, newSecret.value, varNames);
  const setupRunning = running || env?.setupRunning === true;
  const runBlocked = dirty ? COPY.runNeedsSave : env !== null && env.setupScript.trim() === "" ? COPY.runNeedsScript : null;
  const last = env?.lastSetup == null ? null : lastSetupView(env.lastSetup);

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : setOpen(false))}>
      <DialogContent data-testid="board-environment" className="max-h-[85vh] max-w-xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{COPY.title}</DialogTitle>
          <DialogDescription>{COPY.intro}</DialogDescription>
        </DialogHeader>
        {loadError !== null ? (
          <p role="alert" data-testid="environment-load-error" className="text-[12px] text-danger">
            {loadError}
          </p>
        ) : (
          <div className="flex flex-col gap-4">
            <section className="flex flex-col gap-1">
              <label htmlFor="environment-setup-script" className={LABEL_CLASS}>
                {COPY.scriptLabel}
              </label>
              <Textarea
                id="environment-setup-script"
                data-testid="environment-setup-script"
                className="min-h-24 font-mono text-[12px] md:text-[12px]"
                value={form?.setupScript ?? ""}
                placeholder={COPY.scriptPlaceholder}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                disabled={loading || busy}
                onChange={(e) => {
                  const setupScript = e.target.value;
                  setForm((f) => (f === null ? f : { ...f, setupScript }));
                  setNote(null);
                }}
              />
              <span className={HINT_CLASS}>{COPY.scriptHint}</span>
            </section>

            <section className="flex flex-col gap-1">
              <span className={LABEL_CLASS}>{COPY.runtimesLabel}</span>
              <RowsEditor
                rows={form?.runtimes ?? []}
                hints={form === null ? [] : runtimeRowHints(form.runtimes)}
                disabled={loading || busy}
                testId="environment-runtimes"
                namePlaceholder={COPY.toolPlaceholder}
                valuePlaceholder={COPY.versionPlaceholder}
                addLabel={COPY.addRuntime}
                onChange={(runtimes) => {
                  setForm((f) => (f === null ? f : { ...f, runtimes }));
                  setNote(null);
                }}
              />
              <span className={HINT_CLASS}>{COPY.runtimesHint}</span>
            </section>

            <section className="flex flex-col gap-1">
              <span className={LABEL_CLASS}>{COPY.varsLabel}</span>
              <RowsEditor
                rows={form?.vars ?? []}
                hints={form === null ? [] : varRowHints(form.vars, secretNames)}
                disabled={loading || busy}
                testId="environment-vars"
                namePlaceholder={COPY.namePlaceholder}
                valuePlaceholder={COPY.valuePlaceholder}
                addLabel={COPY.addVar}
                onChange={(vars) => {
                  setForm((f) => (f === null ? f : { ...f, vars }));
                  setNote(null);
                }}
              />
              <span className={HINT_CLASS}>{COPY.varsHint}</span>
            </section>

            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-end gap-2">
                <Button
                  type="button"
                  size="sm"
                  data-testid="environment-save"
                  disabled={loading || busy || !dirty || hint !== null}
                  onClick={() => void save()}
                >
                  {COPY.save}
                </Button>
              </div>
              <NoteLine note={note} testId="environment-note" />
            </div>

            <section className="flex flex-col gap-1.5" data-testid="environment-secrets">
              <span className={LABEL_CLASS}>{COPY.secretsLabel}</span>
              {env !== null && env.secrets.length === 0 ? (
                <span data-testid="environment-secrets-empty" className={HINT_CLASS}>
                  {COPY.secretsEmpty}
                </span>
              ) : null}
              {(env?.secrets ?? []).map((secret) => (
                <div key={secret.name} data-testid="environment-secret" className="flex flex-col gap-0.5">
                  <div className="flex items-center gap-1.5">
                    <Icon name="lock" size="sm" aria-hidden="true" className="text-text-muted" />
                    <span data-testid="environment-secret-name" className="flex-1 truncate font-mono text-[12px] text-text">
                      {secret.name}
                    </span>
                    <span className={HINT_CLASS}>{new Date(secret.updatedAt).toLocaleDateString()}</span>
                    {replacing?.name === secret.name ? null : (
                      <>
                        <Button
                          type="button"
                          size="xs"
                          variant="secondary"
                          data-testid="environment-secret-replace"
                          disabled={busy}
                          onClick={() => {
                            setReplacing({ name: secret.name, value: "" });
                            setSecretNote(null);
                          }}
                        >
                          {COPY.secretReplace}
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="danger"
                          data-testid="environment-secret-remove"
                          disabled={busy}
                          onClick={() => void patchSecret(secret.name, null)}
                        >
                          {COPY.secretRemove}
                        </Button>
                      </>
                    )}
                  </div>
                  {replacing?.name === secret.name ? (
                    <div className="flex items-center gap-1.5">
                      <Input
                        type="password"
                        autoComplete="off"
                        aria-label={`${COPY.secretValuePlaceholder} for ${secret.name}`}
                        data-testid="environment-secret-replace-value"
                        className={`${FIELD_CLASS} flex-1`}
                        value={replacing.value}
                        placeholder={COPY.secretValuePlaceholder}
                        disabled={busy}
                        onChange={(e) => setReplacing({ name: secret.name, value: e.target.value })}
                      />
                      <Button
                        type="button"
                        size="xs"
                        data-testid="environment-secret-replace-save"
                        disabled={busy || replacing.value === ""}
                        onClick={() =>
                          void patchSecret(secret.name, replacing.value).then((ok) => {
                            if (ok) setReplacing(null);
                          })
                        }
                      >
                        {COPY.secretSet}
                      </Button>
                      <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={() => setReplacing(null)}>
                        {COPY.secretCancel}
                      </Button>
                    </div>
                  ) : null}
                  {secret.name === BYOK_ENV_NAME ? <span className={HINT_CLASS}>{COPY.byokHint}</span> : null}
                </div>
              ))}
              <div className="flex flex-col gap-0.5">
                <div className="flex items-center gap-1.5">
                  <Input
                    aria-label={COPY.secretNamePlaceholder}
                    data-testid="environment-secret-new-name"
                    className={`${FIELD_CLASS} w-2/5`}
                    value={newSecret.name}
                    placeholder={COPY.secretNamePlaceholder}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    disabled={loading || busy}
                    onChange={(e) => {
                      setNewSecret((s) => ({ ...s, name: e.target.value }));
                      setSecretNote(null);
                    }}
                  />
                  <Input
                    type="password"
                    autoComplete="off"
                    aria-label={COPY.secretValuePlaceholder}
                    data-testid="environment-secret-new-value"
                    className={`${FIELD_CLASS} flex-1`}
                    value={newSecret.value}
                    placeholder={COPY.secretValuePlaceholder}
                    disabled={loading || busy}
                    onChange={(e) => {
                      setNewSecret((s) => ({ ...s, value: e.target.value }));
                      setSecretNote(null);
                    }}
                  />
                  <Button
                    type="button"
                    size="xs"
                    data-testid="environment-secret-new-set"
                    disabled={loading || busy || newSecret.name === "" || newHint !== null}
                    onClick={() =>
                      void patchSecret(newSecret.name.trim(), newSecret.value).then((ok) => {
                        if (ok) setNewSecret({ name: "", value: "" });
                      })
                    }
                  >
                    {COPY.secretSet}
                  </Button>
                </div>
                {newHint !== null && newSecret.name !== "" ? (
                  <span data-testid="environment-secret-new-hint" className="text-[11px] text-danger">
                    {newHint}
                  </span>
                ) : null}
                {newSecret.name.trim() === BYOK_ENV_NAME ? <span className={HINT_CLASS}>{COPY.byokHint}</span> : null}
              </div>
              <span className={HINT_CLASS}>{COPY.secretsHint}</span>
              <NoteLine note={secretNote} testId="environment-secret-note" />
            </section>

            <section className="flex flex-col gap-1.5" data-testid="environment-setup">
              <div className="flex items-center gap-2">
                <span className={`flex-1 ${LABEL_CLASS}`}>{COPY.lastSetup}</span>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  data-testid="environment-run-setup"
                  disabled={loading || setupRunning || runBlocked !== null}
                  onClick={() => void runSetup()}
                >
                  <Icon name={setupRunning ? "running" : "play"} size="sm" aria-hidden="true" />
                  {setupRunning ? COPY.running : COPY.runSetup}
                </Button>
              </div>
              {runBlocked !== null && !setupRunning && !loading ? <span className={HINT_CLASS}>{runBlocked}</span> : null}
              <NoteLine note={runNote} testId="environment-run-note" />
              {last === null ? (
                env === null ? null : (
                  <span data-testid="environment-last-setup-none" className={HINT_CLASS}>
                    {COPY.neverRun}
                  </span>
                )
              ) : (
                <div data-testid="environment-last-setup" className="flex flex-col gap-1">
                  <span
                    data-testid="environment-last-setup-status"
                    className={`text-[12px] ${last.ok ? "text-text" : "text-danger"}`}
                  >
                    {last.status}
                  </span>
                  <span className={HINT_CLASS}>{last.when}</span>
                  {last.output === "" ? null : (
                    <>
                      <span className={HINT_CLASS}>{COPY.output}</span>
                      <pre
                        data-testid="environment-last-setup-output"
                        className="max-h-48 overflow-auto rounded bg-surface-2 p-2 font-mono text-[11px] whitespace-pre-wrap text-text"
                      >
                        {last.output}
                      </pre>
                    </>
                  )}
                </div>
              )}
            </section>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
