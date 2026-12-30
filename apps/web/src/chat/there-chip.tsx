import { MOVE_COPY } from "@aftermath/contracts";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { UNDER_CLASS, UNDER_NAME_CLASS } from "./composer-controls";

/** Where a thread sent to another machine works, under its composer; its menu brings the thread back. */
export function ThereChip({ name, cloud, bringing, waiting, onBringBack }: { readonly name: string; readonly cloud: boolean; readonly bringing: boolean; /** It has not begun there: there is nothing to bring back. */ readonly waiting: boolean; readonly onBringBack: () => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" data-testid="thread-runs-there" title={name} disabled={bringing || waiting} className={cn(UNDER_CLASS, "inline-flex min-w-0 items-center data-[state=open]:bg-s3-fill")}>
          <Icon name={cloud ? "cloud" : "server"} size="sm" aria-hidden="true" />
          <span className={cn("min-w-0 truncate", UNDER_NAME_CLASS)}>{name}</span>
          {waiting ? null : <Icon name="chevronDown" size="sm" aria-hidden="true" />}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top">
        <DropdownMenuItem data-testid="thread-move-bring-back" onSelect={onBringBack}>
          <Icon name="computer" size="sm" aria-hidden="true" />
          {MOVE_COPY.there.bringBack}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
