import { useState } from "react";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardBody, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Combobox, type ComboboxOption } from "@/components/ui/combobox";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectLabel, SelectGroup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { EmptyState } from "@/components/ui/empty-state";
import { Field, SettingRow } from "@/components/ui/field";
import { HUE_TEXT, HUE_TINT, HUES } from "@/components/ui/hue";
import { Icon, type IconName } from "@/components/ui/icon";
import { ILLUSTRATION_NAMES, Illustration, illustrationTitle } from "@/components/ui/illustration";
import { Input } from "@/components/ui/input";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { ListItem } from "@/components/ui/list-item";
import { Meter, Progress } from "@/components/ui/progress";
import { Section } from "@/components/ui/section";
import { SegmentedControl, SegmentedControlItem, Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/segmented-control";
import { STATUS_TONES, StatusBadge, StatusDot } from "@/components/ui/status";
import { STEP_TONE_LABEL, STEP_TONES, StepMark } from "@/components/ui/step-mark";
import { Stepper } from "@/components/ui/stepper";
import { Switch } from "@/components/ui/switch";
import { ColorDot, TintedIcon } from "@/components/ui/tinted-icon";
import { Toolbar, ToolbarButton, ToolbarGroup, ToolbarOverflow, ToolbarSeparator } from "@/components/ui/toolbar";

/** Every primitive of `components/ui`, built only on tokens, on one sheet (see `gallery-host.tsx`). */
export function DesignGallery({ onClose }: { readonly onClose: () => void }) {
  const [notify, setNotify] = useState(true);
  const [view, setView] = useState("board");
  const [lastAction, setLastAction] = useState("none");
  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent data-testid="design-gallery" className="flex h-5/6 flex-col gap-6 overflow-y-auto sm:max-w-4xl">
        <div className="flex flex-col gap-1">
          <DialogTitle className="text-ui-title">Design system</DialogTitle>
          <DialogDescription className="text-ui-sm">The primitives of the app, in the current theme.</DialogDescription>
        </div>

        <div data-testid="ds-toolbar" className="rounded-lg border border-border">
          <Toolbar aria-label="Gallery actions">
            <ToolbarGroup>
              <ToolbarButton aria-label="New">
                <Icon name="add" />
              </ToolbarButton>
              <ToolbarButton aria-label="Refresh">
                <Icon name="refresh" />
              </ToolbarButton>
              <ToolbarSeparator />
              <ToolbarButton>
                <Icon name="branch" />
                main
              </ToolbarButton>
            </ToolbarGroup>
            <ToolbarGroup align="end">
              <ToolbarButton aria-label="Search">
                <Icon name="search" />
              </ToolbarButton>
              <ToolbarOverflow>
                <DropdownMenuItem>Rename</DropdownMenuItem>
                <DropdownMenuItem variant="destructive">Delete</DropdownMenuItem>
              </ToolbarOverflow>
            </ToolbarGroup>
          </Toolbar>
        </div>

        <div className="grid grid-cols-2 gap-6">
          <Section data-testid="ds-section" title="Notifications" description="When Aftermath tells you something happened.">
            <SettingRow label="Notify when a turn ends" hint="Only while the window is in the background.">
              <Switch data-testid="ds-switch" checked={notify} onCheckedChange={setNotify} />
            </SettingRow>
            <SettingRow label="Sound">
              <Switch defaultChecked={false} />
            </SettingRow>
            <SettingRow label="Version" hint="Read-only row" />
          </Section>

          <Card data-testid="ds-card">
            <CardHeader>
              <div className="flex min-w-0 flex-col gap-1">
                <CardTitle>Fix the login redirect</CardTitle>
                <CardDescription>In review since 10:42</CardDescription>
              </div>
              <CardAction>
                <StatusBadge tone="running" dot>
                  Running
                </StatusBadge>
              </CardAction>
            </CardHeader>
            <CardBody>
              <Progress aria-label="Review progress" value={60} />
              <Progress aria-label="Preparing" value={null} />
              <Field label="Branch name" hint="Letters, digits and dashes.">
                <Input data-testid="ds-field-input" defaultValue="fix/login-redirect" />
              </Field>
            </CardBody>
            <CardFooter>
              <Button variant="secondary" size="sm">
                Discard
              </Button>
              <Button size="sm">Merge</Button>
              <Button data-testid="ds-primary-lit" size="sm" variant="primary">
                Ship
              </Button>
            </CardFooter>
          </Card>
        </div>

        <div className="flex flex-wrap items-center gap-6">
          <SegmentedControl data-testid="ds-segmented" aria-label="View" value={view} onValueChange={setView}>
            <SegmentedControlItem value="board">Board</SegmentedControlItem>
            <SegmentedControlItem value="list">List</SegmentedControlItem>
            <SegmentedControlItem value="timeline">Timeline</SegmentedControlItem>
          </SegmentedControl>
          <span data-testid="ds-segmented-value" className="text-ui-sm text-text-muted">
            {view}
          </span>
          <KbdGroup>
            <Kbd>⌘</Kbd>
            <Kbd>K</Kbd>
          </KbdGroup>
          <span className="flex items-center gap-2 text-text-muted">
            <Icon name="folderOpen" size="sm" />
            <Icon name="folderOpen" size="md" />
            <Icon name="folderOpen" size="lg" />
          </span>
        </div>

        <div data-testid="ds-buttons" className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="primary">
            Primary
          </Button>
          <Button size="sm" variant="outline">
            Outline
          </Button>
          <Button size="sm" variant="quiet">
            Quiet
          </Button>
          <Button size="row" variant="chip">
            <Icon name="branch" />
            main
          </Button>
          <Button size="icon-compact" variant="quiet" aria-label="Add">
            <Icon name="add" />
          </Button>
          <Button size="sm" variant="danger">
            Remove
          </Button>
          <Badge variant="secondary">Label</Badge>
        </div>

        <Tabs data-testid="ds-tabs" defaultValue="files">
          <TabsList aria-label="Review">
            <TabsTrigger value="files">Files</TabsTrigger>
            <TabsTrigger value="commits">Commits</TabsTrigger>
          </TabsList>
          <TabsContent value="files" className="text-ui-base text-text">
            Three files changed.
          </TabsContent>
          <TabsContent value="commits" className="text-ui-base text-text">
            Two commits.
          </TabsContent>
        </Tabs>

        <div data-testid="ds-status" className="flex flex-col gap-3">
          <div className="flex flex-wrap gap-2">
            {STATUS_TONES.map((tone) => (
              <StatusBadge key={tone} tone={tone} data-testid={`ds-status-${tone}`}>
                {tone}
              </StatusBadge>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-4 text-ui-sm text-text">
            {STATUS_TONES.map((tone) => (
              <span key={tone} className="flex items-center gap-1.5">
                <StatusDot tone={tone} />
                {tone}
              </span>
            ))}
          </div>
          <Meter aria-label="Weekly usage" value={82} warnAt={75} dangerAt={95} valueText="82 percent" />
        </div>

        <ColorFoundation />

        <Stepper
          data-testid="ds-stepper"
          aria-label="Setup steps"
          steps={[
            { id: "welcome", label: "Welcome" },
            { id: "agent", label: "Agent" },
            { id: "project", label: "Project" },
            { id: "phone", label: "Phone" },
          ]}
          current="project"
          done={["welcome"]}
        />

        <MenuShowcase />

        <div className="grid grid-cols-2 gap-6">
          <div data-testid="ds-list" className="flex flex-col gap-0.5 rounded-xl border border-border bg-surface p-1">
            <ContextMenu>
              <ContextMenuTrigger asChild>
                <ListItem asChild data-testid="ds-context-trigger" icon={<Icon name="branch" />} title="fix/login-redirect" meta="2 ahead, 0 behind" trailing={<Kbd>⇧F10</Kbd>}>
                  <button type="button" />
                </ListItem>
              </ContextMenuTrigger>
              <ContextMenuContent data-testid="ds-context-menu">
                <ContextMenuItem icon="edit" onSelect={() => setLastAction("rename")}>
                  Rename
                  <ContextMenuShortcut>⌘R</ContextMenuShortcut>
                </ContextMenuItem>
                <ContextMenuItem icon="copy" description="fix/login-redirect" onSelect={() => setLastAction("copy")}>
                  Copy name
                </ContextMenuItem>
                <ContextMenuSeparator />
                <ContextMenuItem icon="delete" variant="destructive" onSelect={() => setLastAction("delete")}>
                  Delete
                </ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
            <ListItem selected icon={<Icon name="branch" />} title="main" meta="Default branch" trailing={<StatusDot tone="success" label="Up to date" />} />
            <span data-testid="ds-context-last" className="px-3 py-1 text-ui-xs text-text-muted">
              Last action: {lastAction}
            </span>
          </div>
          <div data-testid="ds-empty" className="rounded-xl border border-border">
            <EmptyState
              icon="inbox"
              title="No cards in review"
              description="Cards move here when their run finishes."
              action={<Button size="sm" variant="secondary">New card</Button>}
            />
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

const BRANCHES: ReadonlyArray<ComboboxOption> = [
  { value: "main", label: "main", icon: "branch", meta: "Default", group: "Local" },
  { value: "fix/login-redirect", label: "fix/login-redirect", icon: "branch", description: "2 ahead · 1 hour ago", group: "Local" },
  { value: "feature/menus-combobox", label: "feature/menus-combobox", icon: "branch", description: "Draft pull request 412", group: "Local" },
  { value: "origin/release-0.0.7", label: "origin/release-0.0.7", icon: "cloud", group: "Remote" },
  { value: "origin/ui-v3", label: "origin/ui-v3", icon: "cloud", group: "Remote" },
];
const LABELS: ReadonlyArray<ComboboxOption> = ["bug", "feature", "chore", "docs", "design", "perf"].map((l) => ({ value: l, label: l }));

/** Menus, selects and comboboxes (UI v3: SidebarSlack, ComposerSlack, GitSlack), open by hand. */
function MenuShowcase() {
  const [branch, setBranch] = useState("main");
  const [labels, setLabels] = useState<string[]>(["bug"]);
  const [extra, setExtra] = useState<ComboboxOption[]>([]);
  const [model, setModel] = useState("opus");
  const [view, setView] = useState("board");
  const [compact, setCompact] = useState(false);
  const [picked, setPicked] = useState("none");
  return (
    <div data-testid="ds-menus" className="flex flex-wrap items-center gap-3">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="secondary" size="sm" data-testid="ds-dropdown-trigger">
            Workspace
            <Icon name="chevronDown" size="sm" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent data-testid="ds-dropdown-menu" align="start" className="w-64">
          <DropdownMenuLabel>Workspace</DropdownMenuLabel>
          <DropdownMenuItem icon="organization" description="6 members · 3 projects" onSelect={() => setPicked("acme")}>
            Acme
          </DropdownMenuItem>
          <DropdownMenuItem icon="compose" shortcut="⌘N" onSelect={() => setPicked("new thread")}>
            New thread
          </DropdownMenuItem>
          <DropdownMenuItem icon="board" meta="12 open" onSelect={() => setPicked("board")}>
            Open board
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>View</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={view} onValueChange={setView}>
            <DropdownMenuRadioItem value="board" icon="board">
              Board
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="list" icon="tasks">
              List
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
          <DropdownMenuCheckboxItem checked={compact} onCheckedChange={setCompact}>
            Compact cards
          </DropdownMenuCheckboxItem>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger icon="move">Move to</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuItem icon="folder">aftermath</DropdownMenuItem>
              <DropdownMenuItem icon="folder">posely-backend</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuSeparator />
          <DropdownMenuItem icon="delete" variant="destructive" shortcut="⌘⌫" onSelect={() => setPicked("delete")}>
            Delete board
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Select value={model} onValueChange={setModel}>
        <SelectTrigger data-testid="ds-select" aria-label="Model" size="sm" icon="model" className="w-44">
          <SelectValue placeholder="Model" />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            <SelectLabel>Claude</SelectLabel>
            <SelectItem value="opus">Opus 5.5</SelectItem>
            <SelectItem value="sonnet" description="Faster, cheaper">
              Sonnet 5.5
            </SelectItem>
            <SelectItem value="haiku">Haiku 5.5</SelectItem>
          </SelectGroup>
        </SelectContent>
      </Select>

      <Combobox
        data-testid="ds-combobox"
        contentTestId="ds-combobox-list"
        aria-label="Branch"
        size="sm"
        className="w-56"
        searchPlaceholder="Find a branch…"
        emptyText="No branches match"
        options={[...BRANCHES, ...extra]}
        value={branch}
        onValueChange={setBranch}
        onCreate={(q) => {
          setExtra((x) => [...x, { value: q, label: q, icon: "newBranch", group: "Local" }]);
          setBranch(q);
        }}
        createLabel={(q) => <>Create branch “{q}”</>}
        actions={[{ id: "fetch", label: "Fetch remotes", icon: "refresh", onSelect: () => setPicked("fetch"), testId: "ds-combobox-fetch" }]}
      />

      <Combobox
        multiple
        data-testid="ds-combobox-multi"
        aria-label="Labels"
        size="sm"
        className="w-44"
        placeholder="Labels"
        options={LABELS}
        value={labels}
        onValueChange={setLabels}
      />

      <Combobox data-testid="ds-combobox-loading" aria-label="Repository" size="sm" className="w-44" placeholder="Repository" loading options={[]} value={null} onValueChange={() => undefined} />

      <span data-testid="ds-menu-last" className="text-ui-xs text-text-muted">
        Picked: {picked} · {branch}
      </span>
    </div>
  );
}

/** One icon per hue in the tinted-icon row (UI 8). */
const HUE_ICONS: readonly IconName[] = ["branch", "board", "terminal", "chat", "settings", "usage", "review", "test"];
const PEOPLE = ["Ada Lovelace", "Grace Hopper", "Alan Turing", "Katherine Johnson", "Linus", "Margaret Hamilton", "Claude", "Barbara Liskov"];

/** UI 15: a step kind per tone, as the activity timeline draws them. */
const STEP_ICON: Readonly<Record<(typeof STEP_TONES)[number], IconName>> = {
  neutral: "move",
  running: "play",
  success: "approve",
  warning: "review",
  danger: "test",
  info: "auto",
  accent: "account",
};

/**
 * UI 8: the categorical palette (each hue's text on its tint, its dot and badge), tinted icons
 * at every size, the step marks of every tone (UI 15), avatars and the illustration set, so the
 * audit sees them in every theme.
 */
function ColorFoundation() {
  return (
    <div data-testid="ds-color" className="flex flex-col gap-6">
      <div data-testid="ds-palette" className="grid grid-cols-4 gap-2">
        {HUES.map((hue) => (
          <div key={hue} data-testid={`ds-hue-${hue}`} data-hue={hue} className={`flex items-center gap-2 rounded-lg px-3 py-2 text-ui-sm font-medium ${HUE_TINT[hue]} ${HUE_TEXT[hue]}`}>
            <ColorDot hue={hue} />
            {hue}
          </div>
        ))}
      </div>
      <div data-testid="ds-badges" className="flex flex-wrap items-center gap-2">
        {HUES.map((hue) => (
          <Badge key={hue} hue={hue}>
            {hue}
          </Badge>
        ))}
      </div>
      <div data-testid="ds-tinted-icons" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          {HUES.map((hue, n) => (
            <TintedIcon key={hue} hue={hue} name={HUE_ICONS[n]!} data-testid={`ds-tinted-${hue}`} />
          ))}
        </div>
        <div className="flex items-center gap-2">
          <TintedIcon hue="violet" name="board" size="sm" />
          <TintedIcon hue="violet" name="board" size="md" />
          <TintedIcon hue="violet" name="board" size="lg" />
          <TintedIcon hue="green" name="success" size="lg" weight="fill" label="Done" />
        </div>
      </div>
      <div data-testid="ds-step-marks" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-4">
          {STEP_TONES.map((tone) => (
            <span key={tone} data-testid={`ds-step-${tone}`} data-tone={tone} className="inline-flex items-center gap-2 text-ui-sm text-text">
              <StepMark name={STEP_ICON[tone]} tone={tone} />
              {STEP_TONE_LABEL[tone]}
            </span>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <StepMark name="terminal" tone="running" size="xs" pulse />
          <StepMark name="fileEdit" tone="success" size="xs" />
          <StepMark name="search" tone="danger" size="xs" />
          <StepMark name="play" tone="running" pulse label="Running" />
        </div>
      </div>
      <div data-testid="ds-avatars" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          {PEOPLE.map((name) => (
            <Avatar key={name} name={name} seed={name} size="md" />
          ))}
        </div>
        <div className="flex items-center gap-2">
          <Avatar name="Grace Hopper" size="xs" />
          <Avatar name="Grace Hopper" size="sm" />
          <Avatar name="Grace Hopper" size="md" />
          <Avatar name="Grace Hopper" size="lg" label="Grace Hopper" />
        </div>
      </div>
      <div data-testid="ds-illustrations" className="grid grid-cols-5 gap-4">
        {ILLUSTRATION_NAMES.map((name) => (
          <figure key={name} className="flex flex-col items-center gap-2">
            <Illustration name={name} data-testid={`ds-illustration-${name}`} />
            <figcaption className="text-ui-xs text-text-muted">{illustrationTitle(name)}</figcaption>
          </figure>
        ))}
      </div>
    </div>
  );
}
