import { useState } from "react";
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
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { Field, SettingRow } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { ListItem } from "@/components/ui/list-item";
import { Meter, Progress } from "@/components/ui/progress";
import { Section } from "@/components/ui/section";
import { SegmentedControl, SegmentedControlItem, Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/segmented-control";
import { STATUS_TONES, StatusBadge, StatusDot } from "@/components/ui/status";
import { Stepper } from "@/components/ui/stepper";
import { Switch } from "@/components/ui/switch";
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
              <Field label="Branch name" hint="Letters, digits and dashes.">
                <Input data-testid="ds-field-input" defaultValue="fix/login-redirect" />
              </Field>
            </CardBody>
            <CardFooter>
              <Button variant="secondary" size="sm">
                Discard
              </Button>
              <Button size="sm">Merge</Button>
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

        <div className="grid grid-cols-2 gap-6">
          <div data-testid="ds-list" className="flex flex-col gap-0.5 rounded-xl border border-border bg-surface p-1">
            <ContextMenu>
              <ContextMenuTrigger asChild>
                <ListItem asChild data-testid="ds-context-trigger" icon={<Icon name="branch" />} title="fix/login-redirect" meta="2 ahead, 0 behind" trailing={<Kbd>⇧F10</Kbd>}>
                  <button type="button" />
                </ListItem>
              </ContextMenuTrigger>
              <ContextMenuContent data-testid="ds-context-menu">
                <ContextMenuItem onSelect={() => setLastAction("rename")}>
                  <Icon name="edit" size="auto" />
                  Rename
                  <ContextMenuShortcut>⌘R</ContextMenuShortcut>
                </ContextMenuItem>
                <ContextMenuItem onSelect={() => setLastAction("copy")}>
                  <Icon name="copy" size="auto" />
                  Copy name
                </ContextMenuItem>
                <ContextMenuSeparator />
                <ContextMenuItem variant="destructive" onSelect={() => setLastAction("delete")}>
                  <Icon name="delete" size="auto" />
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
