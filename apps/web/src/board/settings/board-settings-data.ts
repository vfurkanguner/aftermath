import type { BoardProjectSettingField, BoardSettings, WatchdogLimits } from "@aftermath/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { actionErrorCopy } from "@/data/board";
import { call } from "@/data/connection";
import { useSerial } from "./rows";

/** What a board settings row may write with `SetBoardSettings` (this board's overrides, P7a). */
export type BoardSettingsPatch = {
  readonly agentsManageCards?: boolean;
  readonly agentRunDepth?: number;
  readonly autoPipeline?: boolean;
  readonly updateFromMain?: boolean;
  readonly autoRounds?: number;
  readonly watchdog?: WatchdogLimits;
  readonly reset?: ReadonlyArray<BoardProjectSettingField>;
};

/**
 * This board's settings (`GetBoardSettings({projectId})`) for the sheet's groups: each row saves
 * its own field at once. `overridden(f)`: the board's value is its own (a Reset is offered).
 */
export function useBoardSettingsData(projectId: string) {
  const [settings, setSettings] = useState<BoardSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void call((c) => c.GetBoardSettings({ projectId })).then((r) => {
      if (!live) return;
      if (r.ok) setSettings(r.value);
      else setError(actionErrorCopy(r.error));
    });
    return () => {
      live = false;
    };
  }, [projectId]);
  const serial = useSerial();
  const newest = useRef<BoardSettings | null>(null);
  newest.current = settings ?? newest.current;
  /**
   * Saves the patch `make` builds from the newest stored settings, after any save still running
   * (so a patch built from a whole object, the watchdog's, never overwrites another). The refusal, or null.
   */
  const saveWith = useCallback(
    (make: (current: BoardSettings) => BoardSettingsPatch): Promise<string | null> =>
      serial(async () => {
        const current = newest.current;
        if (current === null) return null;
        const { reset, ...rest } = make(current);
        setBusy(true);
        const r = await call((c) => c.SetBoardSettings({ projectId, ...rest, ...(reset === undefined ? {} : { reset: [...reset] }) }));
        setBusy(false);
        if (!r.ok) {
          const copy = actionErrorCopy(r.error);
          setError(copy);
          return copy;
        }
        newest.current = r.value;
        setError(null);
        setSettings(r.value);
        return null;
      }),
    [projectId, serial],
  );
  const save = useCallback((patch: BoardSettingsPatch): Promise<string | null> => saveWith(() => patch), [saveWith]);
  const overridden = (field: BoardProjectSettingField): boolean => settings?.overridden?.includes(field) === true;
  return { settings, error, busy, save, saveWith, overridden } as const;
}
