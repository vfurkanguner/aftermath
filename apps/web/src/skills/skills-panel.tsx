import { useCallback, useEffect, useMemo, useState } from "react";
import { newSkillProblem, type SkillItem } from "@aftermath/contracts";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Field } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { PageBody, PageEmpty, PageHeader } from "@/components/ui/page";
import { SectionGroup } from "@/components/ui/section";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { call } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { cn } from "@/lib/utils";
import { SKILL_FILTERS, type SkillFilter, filterSkills, skillSourceLabel, skillUsesLabel } from "./skills-view";
import { SearchBox, SkillsPageTitle, rpcErrorText } from "./shared";

/*
 * Skills (UI v3, design `SkillsSlack`): every skill the agent can load, read from disk
 * by the server (`ListSkills`): the projects' `.claude/skills`, Personal (`~/.claude/skills`) and
 * the enabled plugins'. All / Project / Personal, a search, and a switch per skill that adds or
 * drops its `Skill(<name>)` deny rule in `~/.claude/settings.json`. New skill writes a SKILL.md.
 * The page head holds the filter and New skill; with no skill at all, the neutral empty drawing.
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
  const newSkill = (big: boolean) => (
    <Button
      data-testid="skills-new"
      variant="primary"
      size="row"
      className={cn("font-semibold", big ? "h-8 px-3.5 text-ui-base has-[>svg]:px-3.5" : "px-3 has-[>svg]:px-3")}
      onClick={() => setCreating(true)}
    >
      <Icon name="add" size="auto" className="size-3" />
      New skill
    </Button>
  );

  return (
    <div data-testid="skills-panel" className="flex h-full min-h-0 flex-col bg-bg">
      <PageHeader title={<SkillsPageTitle current="skills" />}>
        <SegmentedControl size="sm" className="h-7.5" aria-label="Which skills" value={filter} onValueChange={(v) => setFilter(v as SkillFilter)}>
          {SKILL_FILTERS.map((f) => (
            <SegmentedControlItem key={f.value} value={f.value} data-testid={`skills-filter-${f.value}`} className="h-6.5 flex-none px-2.5">
              {f.label}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        {newSkill(false)}
      </PageHeader>

      {skills !== null && skills.length === 0 && error === null ? (
        <PageEmpty data-testid="skills-empty" icon="skills" title="No skills yet" action={newSkill(true)} />
      ) : (
        <PageBody className="max-w-205">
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
            <SectionGroup data-testid="skills-list" aria-label="Skills" className="overflow-hidden">
              {shown.map((s) => (
                <SkillRow key={`${s.scope}:${s.projectId ?? ""}:${s.name}`} skill={s} onToggle={(on) => void toggle(s, on)} />
              ))}
            </SectionGroup>
          ) : (
            <p data-testid="skills-empty" className="py-6 text-center text-ui-sm text-s3-muted">
              {query.trim() !== "" ? "No skills match." : "No skills here."}
            </p>
          )}
        </PageBody>
      )}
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

/** One skill (a 60 px row): its tile, mono name and where it is from, what it does, More, its switch. */
function SkillRow({ skill, onToggle }: { readonly skill: SkillItem; readonly onToggle: (enabled: boolean) => void }) {
  const copy = (text: string) => void navigator.clipboard?.writeText(text).catch(() => undefined);
  const uses = skillUsesLabel(skill.uses30d);
  return (
    <div
      data-testid="skills-row"
      data-name={skill.name}
      data-scope={skill.scope}
      className="flex min-h-15 items-center gap-3 px-3.5 py-2.5"
    >
      <span className={cn("flex size-8 shrink-0 items-center justify-center rounded-tile bg-s3-fill text-text", !skill.enabled && "opacity-60")}>
        <Icon name="skills" size="sm" />
      </span>
      <span data-testid="skills-row-text" className={cn("flex min-w-0 flex-1 flex-col gap-0.75", !skill.enabled && "opacity-60")}>
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate font-mono text-ui-sm font-medium text-text">{skill.name}</span>
          <span data-testid="skills-source" className="inline-flex h-5 shrink-0 items-center rounded-sm bg-s3-fill px-1.75 text-ui-xs font-medium whitespace-nowrap text-s3-muted">
            {skillSourceLabel(skill)}
          </span>
        </span>
        <span className="truncate text-ui-sm text-s3-muted" title={skill.description}>
          {skill.description || "No description"}
        </span>
      </span>
      {uses === null ? null : (
        <span data-testid="skills-uses" data-uses={skill.uses30d} title="Last 30 days" className="shrink-0 text-ui-sm whitespace-nowrap text-s3-muted tabular-nums">
          {uses}
        </span>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button data-testid="skills-more" variant="quiet" size="icon-xs" aria-label={`More for ${skill.name}`} className="size-6.5">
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
      <DialogContent data-testid="skills-new-dialog" aria-describedby={undefined} className="sm:max-w-120">
        <DialogHeader>
          <DialogTitle className="text-ui-headline font-bold">New skill</DialogTitle>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Field size="sm" label="Name" hint="Lower-case letters, digits and dashes">
            <Input
              data-testid="skills-new-name"
              value={name}
              autoFocus
              placeholder="release-notes"
              className="font-mono"
              onChange={(e) => setName(e.target.value.toLowerCase().replace(/\s+/g, "-"))}
            />
          </Field>
          <Field size="sm" label="When to use it">
            <Textarea
              data-testid="skills-new-description"
              value={description}
              rows={3}
              placeholder="Write release notes from the cards merged since the last tag"
              onChange={(e) => setDescription(e.target.value)}
            />
          </Field>
          <Field size="sm" label="Where">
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
            <Button type="button" variant="outline" size="row" className="px-3 font-semibold" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button data-testid="skills-new-create" type="submit" variant="primary" size="row" className="px-3 font-semibold" disabled={busy}>
              Create skill
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
