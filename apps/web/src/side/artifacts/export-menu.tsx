import type { AgentInfo } from "@aftermath/contracts";
import { AgentLogoMark } from "@/components/agent-logo";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon, type IconName } from "@/components/ui/icon";
import { FILE_KINDS, FILE_NAMES, type FileKind } from "./design-export";

/*
 * A design's one way out: to an agent of this Mac, to another through the clipboard, or to files.
 * An earlier version is only saved: the agents work from the newest.
 */

const FILE_ICONS: Readonly<Record<FileKind, IconName>> = { png: "image", svg: "vector", pdf: "filePdf", html: "code", zip: "fileZip" };

export function ExportMenu({ busy, screens, agents, onHandOff, onCopy, onSave, onChoose }: { busy: boolean; screens: number; agents: readonly AgentInfo[] | null; onHandOff: (agentId: string) => void; onCopy: () => void; onSave: (as: FileKind) => void; onChoose: () => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="primary" size="xs" data-testid="design-export" disabled={busy || screens === 0} title={screens === 0 ? "Nothing is drawn yet" : undefined}>
          {busy ? "Saving…" : "Export"}
          <Icon name="chevronDown" size="sm" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        {agents === null ? null : (
          <>
            <DropdownMenuGroup aria-label="Hand off to">
              <DropdownMenuLabel>Hand off to</DropdownMenuLabel>
              {agents.map((a) => (
                <DropdownMenuItem key={a.id} icon={<AgentLogoMark agent={a.id} size="md" />} data-testid={`export-agent-${a.id}`} onSelect={() => onHandOff(a.id)}>
                  {a.label}
                </DropdownMenuItem>
              ))}
              <DropdownMenuItem icon="copy" data-testid="export-copy" onSelect={onCopy}>
                Copy for another agent
              </DropdownMenuItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
          </>
        )}
        <DropdownMenuGroup aria-label="Save">
          <DropdownMenuLabel className="flex justify-between">
            Save
            <span>{screens === 1 ? "1 screen" : `${screens} screens`}</span>
          </DropdownMenuLabel>
          <div className="grid grid-cols-5 gap-1.5 px-1 pt-0.5 pb-1.5">
            {FILE_KINDS.map((as) => (
              <DropdownMenuItem key={as} data-testid={`artifact-export-${as}`} onSelect={() => onSave(as)} className="h-14 flex-col justify-center gap-1 bg-s3-fill px-0 text-ui-sm data-[highlighted]:bg-s3-fill-2">
                <Icon name={FILE_ICONS[as]} aria-hidden />
                {FILE_NAMES[as]}
              </DropdownMenuItem>
            ))}
          </div>
          <DropdownMenuItem data-testid="export-choose" onSelect={onChoose} className="justify-between">
            Choose screens and size
            <Icon name="chevronRight" size="sm" aria-hidden />
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
