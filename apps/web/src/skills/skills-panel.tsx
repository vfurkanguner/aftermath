import { useCallback, useEffect, useMemo, useState } from "react";
import { newSkillProblem, type SkillItem } from "@aftermath/contracts";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { Field } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { call } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { cn } from "@/lib/utils";
import { SKILL_FILTERS, type SkillFilter, filterSkills, skillSourceLabel } from "./skills-view";
import { SearchBox, rpcErrorText } from "./shared";

/*
 * UI v2 Skills (docs/design/ui-v2/V2Skills.dc.html, its component Skills.dc.html): every skill the agent can load, read from disk
 * by the server (`ListSkills`): the projects' `.claude/skills`, Personal (`~/.claude/skills`) and
 * the enabled plugins'. All / Project / Personal, a search, and a switch per skill that adds or
 * drops its `Skill(<name>)` deny rule in `~/.claude/settings.json`. New skill writes a SKILL.md.
 */

const PERSONAL = "personal";

export function SkillsPanel() {
  const [skills, setSkills] = useState<ReadonlyArray<SkillItem> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<SkillFilter>("all");
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    const r = await call((c) => c.ListSkills({}));
    if (r.ok) {
      setSkills(r.value.skills);
      setError(null);
    } else setError(rpcErrorText(r.error));
  }, []);
  useEffect(() => {
    void load();
    // A skill added in a terminal or an editor shows when the window comes back.
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [load]);

  const toggle = async (skill: SkillItem, enabled: boolean) => {
    const set = (on: boolean) => setSkills((prev) => prev?.map((s) => (s.name === skill.name ? { ...s, enabled: on } : s)) ?? prev);
    set(enabled);
    const r = await call((c) => c.SetSkillEnabled({ name: skill.name, enabled }));
    if (!r.ok) {
      set(!enabled);
      setError(rpcErrorText(r.error));
    } else setError(null);
  };

  const shown = useMemo(() => filterSkills(skills ?? [], filter, query), [skills, filter, query]);

  return (
    <div data-testid="skills-panel" className="flex h-full min-h-0 flex-col overflow-auto bg-bg">
      <div className="mx-auto flex w-full max-w-220 flex-col gap-6 px-8 pt-8 pb-12">
        <header className="flex items-center gap-2">
          <div className="mr-auto flex min-w-0 flex-col gap-1">
            <h2 className="screen-title font-semibold text-text">Skills</h2>
            <span className="text-ui-sm text-text-muted">Instructions an agent loads when a task fits them</span>
          </div>
          <SegmentedControl aria-label="Which skills" value={filter} onValueChange={(v) => setFilter(v as SkillFilter)}>
            {SKILL_FILTERS.map((f) => (
              <SegmentedControlItem key={f.value} value={f.value} data-testid={`skills-filter-${f.value}`}>
                {f.label}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
          {/* Skills.dc.html: 30 high, radius 8, 12 px, padded 12 (Button sm is 32, 13 px). */}
          <Button
            data-testid="skills-new"
            variant="primary"
            size="sm"
            className="h-7.5 rounded-md px-3 text-ui-sm has-[>svg]:px-3"
            onClick={() => setCreating(true)}
          >
            <Icon name="add" size="sm" />
            New skill
          </Button>
        </header>

        <SearchBox testId="skills-search" label="Search skills" value={query} onChange={setQuery} />

        {error !== null ? (
          <p data-testid="skills-error" role="alert" className="text-ui-sm text-status-danger">
            {error}
          </p>
        ) : null}

        {skills === null ? (
          error === null ? (
            <div className="flex justify-center py-12">
              <Spinner />
            </div>
          ) : null
        ) : shown.length > 0 ? (
          <Card data-testid="skills-list" aria-label="Skills" className="overflow-hidden rounded-2xl border-sidebar-line">
            <ul className="divide-y divide-sidebar-line">
              {shown.map((s) => (
                <li key={`${s.scope}:${s.projectId ?? ""}:${s.name}`}>
                  <SkillRow skill={s} onToggle={(on) => void toggle(s, on)} />
                </li>
              ))}
            </ul>
          </Card>
        ) : (
          <EmptyState
            data-testid="skills-empty"
            icon="skills"
            title={query.trim() !== "" ? "No skills match" : "No skills yet"}
            description={
              query.trim() !== ""
                ? "Try another word."
                : "A skill is a SKILL.md in a project's .claude/skills, in ~/.claude/skills, or in a plugin."
            }
          />
        )}
      </div>
      <NewSkillDialog
        open={creating}
        onOpenChange={setCreating}
        onCreated={(skill) => {
          setSkills((prev) => [...(prev ?? []).filter((s) => s.path !== skill.path), skill]);
          void load();
        }}
      />
    </div>
  );
}

/** One skill: its mark, name and where it is from, what it does, More, and its switch. */
function SkillRow({ skill, onToggle }: { readonly skill: SkillItem; readonly onToggle: (enabled: boolean) => void }) {
  const copy = (text: string) => void navigator.clipboard?.writeText(text).catch(() => undefined);
  return (
    <div data-testid="skills-row" data-name={skill.name} data-scope={skill.scope} className="flex min-h-18 items-center gap-3.5 px-4 py-3">
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-sidebar-hover text-text">
        <Icon name="skills" />
      </span>
      <span data-testid="skills-row-text" className="flex min-w-0 flex-1 flex-col gap-1.25">
        <span className="flex min-w-0 items-center gap-2">
          <span className={cn("truncate font-mono text-ui-base", skill.enabled ? "text-text" : "text-text-muted")}>{skill.name}</span>
          <span data-testid="skills-source" className="inline-flex h-5 shrink-0 items-center rounded-sm bg-sidebar-hover px-1.75 text-ui-xs whitespace-nowrap text-text-muted">
            {skillSourceLabel(skill)}
          </span>
        </span>
        <span className="truncate text-ui-sm text-text-muted" title={skill.description}>
          {skill.description || "No description"}
        </span>
      </span>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button data-testid="skills-more" variant="ghost" size="icon-xs" aria-label={`More for ${skill.name}`} className="text-text-muted">
            <Icon name="more" size="sm" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => copy(`/${skill.name}`)}>
            <Icon name="copy" size="sm" />
            Copy /{skill.name}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => copy(skill.path)}>
            <Icon name="copy" size="sm" />
            Copy the SKILL.md path
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Switch data-testid="skills-switch" checked={skill.enabled} onCheckedChange={onToggle} aria-label={`${skill.name} enabled`} />
    </div>
  );
}

/** New skill: a name, when to use it, and where it lives (Personal or a project). */
function NewSkillDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCreated: (skill: SkillItem) => void;
}) {
  const workspace = useWorkspace();
  const projects = useMemo(() => (workspace?.projects ?? []).map(({ project }) => ({ id: project.id, name: project.name })), [workspace]);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [where, setWhere] = useState<string>(PERSONAL);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName("");
    setDescription("");
    setWhere(PERSONAL);
    setError(null);
  }, [open]);

  const submit = async () => {
    const problem = newSkillProblem(name, description);
    if (problem !== null) {
      setError(problem);
      return;
    }
    setBusy(true);
    const r = await call((c) => c.CreateSkill({ name, description, ...(where === PERSONAL ? {} : { projectId: where }) }));
    setBusy(false);
    if (!r.ok) {
      setError(rpcErrorText(r.error));
      return;
    }
    onCreated(r.value);
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="skills-new-dialog">
        <DialogHeader>
          <DialogTitle>New skill</DialogTitle>
          <DialogDescription>Makes a SKILL.md the agent loads when a task fits its description.</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Field label="Name" hint="Lower-case letters, digits and dashes">
            <Input
              data-testid="skills-new-name"
              value={name}
              autoFocus
              placeholder="release-notes"
              className="font-mono"
              onChange={(e) => setName(e.target.value.toLowerCase().replace(/\s+/g, "-"))}
            />
          </Field>
          <Field label="When to use it">
            <Textarea
              data-testid="skills-new-description"
              value={description}
              rows={3}
              placeholder="Write release notes from the cards merged since the last tag"
              onChange={(e) => setDescription(e.target.value)}
            />
          </Field>
          <Field label="Where">
            <Select value={where} onValueChange={setWhere}>
              <SelectTrigger data-testid="skills-new-where">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={PERSONAL}>Personal (~/.claude/skills)</SelectItem>
                {projects.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.name} (.claude/skills)
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          {error !== null ? (
            <p data-testid="skills-new-error" role="alert" className="text-ui-sm text-status-danger">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button data-testid="skills-new-create" type="submit" variant="primary" disabled={busy}>
              Create skill
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
