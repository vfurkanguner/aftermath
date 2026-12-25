import { useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { boxText, type Field, hexOf, pickedHex, stepped, written } from "./design-properties";

/* One value with its name: a number, a colour, a choice or words. */

/** A design's own colour, by name. */
export interface NamedColor {
  readonly id: string;
  readonly value: string;
}
interface FieldProps {
  readonly field: Field;
  /** Null: those taken differ. */
  readonly value: string | null;
  /** Written on the element itself: it can be taken off. */
  readonly own?: boolean;
  readonly disabled?: boolean;
  readonly colors?: readonly NamedColor[];
  /** `done`: not in the middle of a drag. */
  readonly onSet: (value: string, done: boolean) => void;
}

/** Text that is stored as it is left or Enter is pressed; the arrows step a number. */
function TextBox({ id, field, value, disabled, onSet, className }: Omit<FieldProps, "own" | "colors"> & { id: string; className?: string }) {
  const shown = value === null ? "" : boxText(field, value);
  const [typed, setTyped] = useState<string | null>(null);
  const bad = typed !== null && written(field, typed) === null;
  // Escape must not store what was typed.
  const left = useRef(false);
  const store = (): void => {
    const next = typed === null || left.current ? null : written(field, typed);
    left.current = false;
    setTyped(null);
    if (next !== null && next !== "" && typed !== shown) onSet(next, true);
  };
  return (
    <Input
      id={id}
      data-testid={`property-${field.name}`}
      value={typed ?? shown}
      placeholder={value === null ? "Mixed" : undefined}
      disabled={disabled}
      aria-invalid={bad || undefined}
      onChange={(e) => setTyped(e.target.value)}
      onFocus={(e) => e.currentTarget.select()}
      onBlur={store}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter") store();
        else if (e.key === "Escape") {
          left.current = true;
          e.currentTarget.blur();
        } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
          const next = stepped(field, typed ?? shown, (e.key === "ArrowUp" ? 1 : -1) * (e.shiftKey ? 10 : 1));
          if (next === null) return;
          e.preventDefault();
          setTyped(null);
          onSet(written(field, next)!, false);
        }
      }}
      className={cn("h-7 px-2 text-ui-sm tabular-nums", className)}
    />
  );
}

export function FieldBox({ field, value, own = false, disabled = false, colors = [], onSet }: FieldProps) {
  const id = useId();
  const options = field.options ?? [];
  const known = value !== null && options.some(([v]) => v === value);
  return (
    <div className={cn("flex min-w-0 flex-col gap-1", (field.kind === "color" || field.kind === "text") && "col-span-2")}>
      <span className="flex h-4 items-center gap-1">
        <label htmlFor={id} className={cn("truncate text-ui-sm", own ? "text-text" : "text-text-muted")}>
          {field.label}
        </label>
        {own && !disabled ? (
          <button type="button" aria-label={`Take off ${field.label.toLowerCase()}`} title="Set by hand. Take it off" data-testid={`property-off-${field.name}`} onClick={() => onSet("", true)} className="rounded-sm text-tint outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-ring">
            <Icon name="close" size="sm" />
          </button>
        ) : null}
      </span>
      {field.kind === "choice" ? (
        <Select value={value ?? ""} disabled={disabled} onValueChange={(v) => onSet(v, true)}>
          <SelectTrigger id={id} size="xs" data-testid={`property-${field.name}`} className="h-7 w-full px-2">
            <SelectValue placeholder="Mixed" />
          </SelectTrigger>
          <SelectContent>
            {known || value === null || value === "" ? null : <SelectItem value={value}>{value.length > 24 ? "Its own" : value}</SelectItem>}
            {options.map(([v, label]) => (
              <SelectItem key={v} value={v}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : field.kind === "color" ? (
        <span className="flex items-center gap-1.5">
          <input type="color" aria-label={`${field.label}, picked`} disabled={disabled} value={pickedHex(value ?? "")} onChange={(e) => onSet(e.target.value, false)} className={cn("size-7 shrink-0 cursor-pointer appearance-none overflow-hidden rounded-md border border-border bg-transparent p-0 [&::-webkit-color-swatch]:border-0 [&::-webkit-color-swatch-wrapper]:p-0", hexOf(value ?? "") === null && "opacity-40")} />
          <TextBox id={id} field={field} value={value} disabled={disabled} onSet={onSet} className="min-w-0 flex-1" />
          {colors.length === 0 ? null : (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" variant="ghost" size="icon-xs" disabled={disabled} aria-label={`${field.label} from the design`} title="A colour of the design">
                  <Icon name="system" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="max-h-72 w-52">
                {colors.map((c) => (
                  <DropdownMenuItem key={c.id} icon={<span className="size-4 rounded-full border border-border" style={{ backgroundColor: c.value }} />} onSelect={() => onSet(`var(--${c.id})`, true)}>
                    {c.id}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </span>
      ) : (
        <TextBox id={id} field={field} value={value} disabled={disabled} onSet={onSet} />
      )}
    </div>
  );
}
