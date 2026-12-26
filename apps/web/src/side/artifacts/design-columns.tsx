import { DESIGN_GRID_LIMITS, type DesignGrid } from "@aftermath/contracts";
import { Button } from "@/components/ui/button";
import { FieldBox } from "./property-fields";
import { FloatingPanel } from "./floating-panel";

/* The column grid over every screen: how many, their margin and gutter. Stored with the design. */

export const FIRST_GRID: DesignGrid = { columns: 4, margin: 16, gutter: 16 };
const NAMES: Readonly<Record<keyof DesignGrid, string>> = { columns: "Columns", margin: "Margin", gutter: "Gutter" };

export function ColumnsPanel({ grid, disabled, onSet, onClose }: { grid: DesignGrid; disabled: boolean; onSet: (grid: DesignGrid | null) => void; onClose: () => void }) {
  return (
    <FloatingPanel
      title="Column grid"
      testId="design-columns"
      place="top"
      onClose={onClose}
      actions={
        disabled ? null : (
          <Button type="button" variant="ghost" size="xs" onClick={() => onSet(null)}>
            Remove
          </Button>
        )
      }
    >
      <div className="grid grid-cols-3 gap-2">
        {(["columns", "margin", "gutter"] as const).map((name) => (
          <FieldBox
            key={name}
            field={{ name, label: NAMES[name], kind: "number", min: name === "columns" ? 1 : 0 }}
            value={String(grid[name])}
            disabled={disabled}
            onSet={(value) => {
              const n = Math.min(DESIGN_GRID_LIMITS[name], Math.round(Number(value)));
              if (Number.isFinite(n)) onSet({ ...grid, [name]: n });
            }}
          />
        ))}
      </div>
    </FloatingPanel>
  );
}
