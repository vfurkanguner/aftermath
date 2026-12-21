import type { ProjectEnvironment } from "@aftermath/contracts";
import { type FocusEvent, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Section } from "@/components/ui/section";
import { Textarea } from "@/components/ui/textarea";
import { actionErrorCopy } from "@/data/board";
import { call } from "@/data/connection";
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
} from "../environment";
import { BlockRow, FieldError, HINT, MONO_FIELD, More, SavedMark, useSavedFlash } from "./rows";

/*
 * Advanced › Environment (cloud 3, project environments; the old "Environment…" dialog): the setup
 * script, Run setup with its last result, the secrets (each set, replaced or removed at once; a
 * value is never shown), and under More the pinned runtimes and plain variables. The script saves
 * when it loses focus; the runtimes and variables when the focus leaves their list or a row is
 * removed, once every row is valid (a row's reason shows under it).
 */

type Note = { readonly text: string; readonly alert: boolean } | null;

const formOf = (env: ProjectEnvironment): EnvironmentForm => ({
  setupScript: env.setupScript,
  runtimes: rowsOf(env.runtimes),
  vars: rowsOf(env.vars),
});

const errorText = (error: unknown, during: "save" | "run" = "save"): string => environmentErrorCopy(error, during) ?? actionErrorCopy(error);

function NoteLine({ note, testId }: { note: Note; testId: string }) {
  if (note === null) return null;
  return (
    <p data-testid={testId} role={note.alert ? "alert" : "status"} className={`text-ui-sm ${note.alert ? "text-danger" : "text-text-muted"}`}>
      {note.text}
    </p>
  );
}

/** Name/value rows with a Remove each and an Add below; each row's reason under it. */
function RowsEditor({
  rows,
  hints,
  disabled,
  testId,
  namePlaceholder,
  valuePlaceholder,
  addLabel,
  onChange,
  onRemoved,
}: {
  rows: ReadonlyArray<EnvRow>;
  hints: ReadonlyArray<string | null>;
  disabled: boolean;
  testId: string;
  namePlaceholder: string;
  valuePlaceholder: string;
  addLabel: string;
  onChange: (rows: EnvRow[]) => void;
  onRemoved: (rows: EnvRow[]) => void;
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
                className={`${MONO_FIELD} w-2/5`}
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
                className={`${MONO_FIELD} flex-1`}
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
                onClick={() => onRemoved(rows.filter((_, j) => j !== i))}
              >
                <Icon name="close" size="sm" aria-hidden="true" />
              </Button>
            </div>
            {hint === null ? null : (
              <span data-testid={`${testId}-hint`} className="text-ui-xs text-danger">
                {hint}
              </span>
            )}
          </div>
        );
      })}
      <div>
        <Button type="button" size="xs" variant="ghost" data-testid={`${testId}-add`} disabled={disabled} onClick={() => onChange([...rows, { name: "", value: "" }])}>
          <Icon name="add" size="sm" aria-hidden="true" />
          {addLabel}
        </Button>
      </div>
    </div>
  );
}

export function EnvironmentGroup({ projectId }: { projectId: string }) {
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
  const saved = useSavedFlash();
  const live = useRef(false);

  useEffect(() => {
    live.current = true;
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
  }, [projectId]);

  const secretNames = env?.secrets.map((s) => s.name) ?? [];
  const loading = env === null || form === null;

  // The newest env and form, for saves queued one after another (a list's blur, then the script's).
  const latest = useRef({ env, form, secretNames });
  latest.current = { env, form, secretNames };
  const chain = useRef<Promise<void>>(Promise.resolve());
  /** Saves what changed in `next` (the form, or the form with a row removed) once it is all valid. */
  const saveNow = async (next: EnvironmentForm | null): Promise<void> => {
    const { env: stored, form: current, secretNames: names } = latest.current;
    const target = next ?? current;
    if (stored === null || target === null) return;
    const patch = environmentPatch(stored, target);
    if (isEmptyPatch(patch) || formHint(target, names) !== null) return;
    setBusy(true);
    const r = await call((c) => c.SetEnvironment({ projectId, ...patch }));
    setBusy(false);
    if (!live.current) return;
    if (!r.ok) {
      setNote({ text: errorText(r.error), alert: true });
      return;
    }
    // The form keeps its other unsaved edits: only the stored side moves.
    latest.current = { ...latest.current, env: r.value };
    setEnv(r.value);
    setNote(null);
    saved.flash();
  };
  const save = (next: EnvironmentForm | null = null): Promise<void> => {
    chain.current = chain.current.then(() => saveNow(next));
    return chain.current;
  };
  // The sheet closed with a valid edit still unsaved: save it.
  useEffect(
    () => () => {
      const { env: e, form: f, secretNames: names } = latest.current;
      if (e === null || f === null) return;
      const patch = environmentPatch(e, f);
      if (!isEmptyPatch(patch) && formHint(f, names) === null) void call((c) => c.SetEnvironment({ projectId, ...patch }));
    },
    [projectId],
  );
  /** Focus left a list (not to another field of it): save. */
  const onListBlur = (e: FocusEvent<HTMLDivElement>): void => {
    if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
    void save();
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
    setSecretNote(null);
    saved.flash();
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

  const dirty = env !== null && form !== null && !isEmptyPatch(environmentPatch(env, form));
  const varNames = form === null ? [] : form.vars.map((row) => row.name.trim()).filter((n) => n !== "");
  const newHint = newSecret.name === "" && newSecret.value === "" ? null : newSecretHint(newSecret.name, newSecret.value, varNames);
  const setupRunning = running || env?.setupRunning === true;
  const runBlocked = dirty ? COPY.runNeedsSave : env !== null && env.setupScript.trim() === "" ? COPY.runNeedsScript : null;
  const last = env?.lastSetup == null ? null : lastSetupView(env.lastSetup);
  const scriptHint = form === null ? null : formHint({ ...form, runtimes: [], vars: [] }, secretNames);

  return (
    <Section title={COPY.title} data-testid="board-environment" data-settings-group="environment" actions={<SavedMark shown={saved.shown} testId="environment-saved" />}>
      {loadError !== null ? (
        <p role="alert" data-testid="environment-load-error" className="px-3.5 py-2.5 text-ui-sm text-danger">
          {loadError}
        </p>
      ) : (
        <>
          <BlockRow label={COPY.scriptLabel} htmlFor="environment-setup-script" hint="Runs in the project folder, outside the sandbox.">
            <Textarea
              id="environment-setup-script"
              data-testid="environment-setup-script"
              className="min-h-20 font-mono text-ui-sm md:text-ui-sm"
              value={form?.setupScript ?? ""}
              placeholder={COPY.scriptPlaceholder}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              disabled={loading}
              onChange={(e) => {
                const setupScript = e.target.value;
                setForm((f) => (f === null ? f : { ...f, setupScript }));
                setNote(null);
              }}
              onBlur={() => void save()}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  void save();
                }
              }}
            />
            <FieldError error={scriptHint} />
            <NoteLine note={note} testId="environment-note" />
          </BlockRow>

          <div data-slot="setting-row" data-testid="environment-setup" className="flex flex-col gap-1.5 px-3.5 py-2.5">
            <div className="flex min-h-8 items-center gap-2">
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-ui-base text-text">{COPY.lastSetup}</span>
                {last === null ? (
                  env === null ? null : (
                    <span data-testid="environment-last-setup-none" className={HINT}>
                      {COPY.neverRun}
                    </span>
                  )
                ) : (
                  <span data-testid="environment-last-setup" className={HINT}>
                    <span data-testid="environment-last-setup-status" className={last.ok ? "text-text" : "text-danger"}>
                      {last.status}
                    </span>
                    {` · ${last.when}`}
                  </span>
                )}
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="environment-run-setup"
                disabled={loading || setupRunning || runBlocked !== null}
                title={runBlocked ?? undefined}
                onClick={() => void runSetup()}
              >
                <Icon name={setupRunning ? "running" : "play"} size="sm" aria-hidden="true" />
                {setupRunning ? COPY.running : COPY.runSetup}
              </Button>
            </div>
            <NoteLine note={runNote} testId="environment-run-note" />
            {last === null || last.output === "" ? null : (
              <pre
                data-testid="environment-last-setup-output"
                className="max-h-48 overflow-auto rounded bg-surface-2 p-2 font-mono text-ui-xs whitespace-pre-wrap text-text"
              >
                {last.output}
              </pre>
            )}
          </div>

          <div data-slot="setting-row" data-testid="environment-secrets" className="flex flex-col gap-1.5 px-3.5 py-2.5">
            <span className="flex flex-col gap-0.5">
              <span className="text-ui-base text-text">{COPY.secretsLabel}</span>
              <span className={HINT}>Sealed on this Mac. Never shown again.</span>
              {/* AFT-615: which runs get the secrets (never an agent's env nor its board jobs) and what is masked. */}
              <span data-testid="environment-secrets-hint" className={HINT}>
                {COPY.secretsHint}
              </span>
            </span>
            {env !== null && env.secrets.length === 0 ? (
              <span data-testid="environment-secrets-empty" className={HINT}>
                {COPY.secretsEmpty}
              </span>
            ) : null}
            {(env?.secrets ?? []).map((secret) => (
              <div key={secret.name} data-testid="environment-secret" className="flex flex-col gap-0.5">
                <div className="flex items-center gap-1.5">
                  <Icon name="lock" size="sm" aria-hidden="true" className="text-text-muted" />
                  <span data-testid="environment-secret-name" className="flex-1 truncate font-mono text-ui-sm text-text">
                    {secret.name}
                  </span>
                  {replacing?.name === secret.name ? null : (
                    <>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        data-testid="environment-secret-replace"
                        disabled={busy}
                        onClick={() => {
                          setReplacing({ name: secret.name, value: "" });
                          setSecretNote(null);
                        }}
                      >
                        {COPY.secretReplace}
                      </Button>
                      <Button type="button" size="xs" variant="ghost" data-testid="environment-secret-remove" disabled={busy} onClick={() => void patchSecret(secret.name, null)}>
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
                      className={`${MONO_FIELD} flex-1`}
                      value={replacing.value}
                      placeholder={COPY.secretValuePlaceholder}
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
                {secret.name === BYOK_ENV_NAME ? <span className={HINT}>{COPY.byokHint}</span> : null}
              </div>
            ))}
            <div className="flex flex-col gap-0.5">
              <div className="flex items-center gap-1.5">
                <Input
                  aria-label={COPY.secretNamePlaceholder}
                  data-testid="environment-secret-new-name"
                  className={`${MONO_FIELD} w-2/5`}
                  value={newSecret.name}
                  placeholder={COPY.secretNamePlaceholder}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  disabled={loading}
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
                  className={`${MONO_FIELD} flex-1`}
                  value={newSecret.value}
                  placeholder={COPY.secretValuePlaceholder}
                  disabled={loading}
                  onChange={(e) => {
                    setNewSecret((s) => ({ ...s, value: e.target.value }));
                    setSecretNote(null);
                  }}
                />
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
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
                <span data-testid="environment-secret-new-hint" className="text-ui-xs text-danger">
                  {newHint}
                </span>
              ) : null}
              {newSecret.name.trim() === BYOK_ENV_NAME ? <span className={HINT}>{COPY.byokHint}</span> : null}
            </div>
            <NoteLine note={secretNote} testId="environment-secret-note" />
          </div>

          <More testId="environment-more" label="Variables and runtimes">
            <div data-slot="setting-row" className="flex flex-col gap-1.5 px-3.5 py-2.5" onBlur={onListBlur}>
              <span className="flex flex-col gap-0.5">
                <span className="text-ui-base text-text">{COPY.varsLabel}</span>
                <span className={HINT}>{"Plain values every agent here gets."}</span>
              </span>
              <RowsEditor
                rows={form?.vars ?? []}
                hints={form === null ? [] : varRowHints(form.vars, secretNames)}
                disabled={loading}
                testId="environment-vars"
                namePlaceholder={COPY.namePlaceholder}
                valuePlaceholder={COPY.valuePlaceholder}
                addLabel={COPY.addVar}
                onChange={(vars) => {
                  setForm((f) => (f === null ? f : { ...f, vars }));
                  setNote(null);
                }}
                onRemoved={(vars) => {
                  const next = form === null ? null : { ...form, vars };
                  setForm(next);
                  void save(next);
                }}
              />
            </div>
            <div data-slot="setting-row" className="flex flex-col gap-1.5 px-3.5 py-2.5" onBlur={onListBlur}>
              <span className="flex flex-col gap-0.5">
                <span className="text-ui-base text-text">{COPY.runtimesLabel}</span>
                <span className={HINT}>{"The setup script gets each as AFTERMATH_RUNTIME_<TOOL>."}</span>
              </span>
              <RowsEditor
                rows={form?.runtimes ?? []}
                hints={form === null ? [] : runtimeRowHints(form.runtimes)}
                disabled={loading}
                testId="environment-runtimes"
                namePlaceholder={COPY.toolPlaceholder}
                valuePlaceholder={COPY.versionPlaceholder}
                addLabel={COPY.addRuntime}
                onChange={(runtimes) => {
                  setForm((f) => (f === null ? f : { ...f, runtimes }));
                  setNote(null);
                }}
                onRemoved={(runtimes) => {
                  const next = form === null ? null : { ...form, runtimes };
                  setForm(next);
                  void save(next);
                }}
              />
            </div>
          </More>
        </>
      )}
    </Section>
  );
}
