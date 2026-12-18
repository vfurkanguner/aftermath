import { MAX_RUNNING_MAX, MAX_RUNNING_MIN, TRACKER_SOURCES, type TrackerSource } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { BOARD_SOURCE_NAME, SourceLogo } from "@/components/source-logos";
import { Button } from "@/components/ui/button";
import { Section } from "@/components/ui/section";
import { setMaxRunning } from "@/data/board";
import { call } from "@/data/connection";
import { useProject } from "@/data/store";
import { PRESENCE_COPY, presenceText, useBoardSharing } from "../board-presence";
import { openTicketImport } from "../board-ui-store";
import { HINT, Row, Stepper, useSettingsSheet } from "./rows";

/*
 * General and Sources (UI v3 BoardSettingsSheetSlack). Only what the server has: the board is its
 * project (name and folder, read here), agents at once (machine-wide), and who sees it (the Share
 * sheet manages it). Duplicate and Archive board are not offered (no server for them).
 */

const GENERAL_COPY = {
  board: "Board",
  name: "Name",
  folder: "Project folder",
  where: "Where agents run",
  agentsAtOnce: "Agents at once",
  agentsAtOnceHint: "Across every project.",
  fewer: "Fewer agents at once",
  more: "More agents at once",
  sharing: "Sharing",
  whoSees: "Who can see it",
  manage: "Manage",
} as const;

export function GeneralPane({ projectId, openShare }: { projectId: string; openShare: () => void }) {
  const project = useProject(projectId);
  const sharing = useBoardSharing(projectId);
  const [max, setMax] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void call((c) => c.GetBoardSettings({})).then((r) => {
      if (live && r.ok) setMax(r.value.maxRunning);
    });
    return () => {
      live = false;
    };
  }, []);
  const change = async (next: number): Promise<void> => {
    setBusy(true);
    const ok = await setMaxRunning(projectId, next);
    setBusy(false);
    if (ok) setMax(next);
  };
  return (
    <div className="flex flex-col gap-7">
      <Section title={GENERAL_COPY.board}>
        <Row label={GENERAL_COPY.name}>
          <span data-testid="board-settings-name" className="truncate text-ui-base text-text">
            {project?.name ?? ""}
          </span>
        </Row>
        <Row label={GENERAL_COPY.folder}>
          <code className="max-w-96 truncate font-mono text-ui-sm text-text-muted select-text" title={project?.path}>
            {project?.path ?? ""}
          </code>
        </Row>
      </Section>
      <Section title={GENERAL_COPY.where}>
        <Row label={GENERAL_COPY.agentsAtOnce} hint={GENERAL_COPY.agentsAtOnceHint}>
          <Stepper
            testId="general-max-running"
            value={max}
            min={MAX_RUNNING_MIN}
            max={MAX_RUNNING_MAX}
            disabled={busy}
            fewer={GENERAL_COPY.fewer}
            more={GENERAL_COPY.more}
            onChange={(n) => void change(n)}
          />
        </Row>
      </Section>
      <Section title={GENERAL_COPY.sharing}>
        <Row label={GENERAL_COPY.whoSees} hint={sharing === null ? PRESENCE_COPY.localHint : PRESENCE_COPY.sharedHint}>
          <span className={HINT}>{sharing === null ? PRESENCE_COPY.local : presenceText(sharing)}</span>
          <Button type="button" size="sm" variant="outline" data-testid="board-settings-share" onClick={openShare}>
            {GENERAL_COPY.manage}
          </Button>
        </Row>
      </Section>
    </div>
  );
}

const SOURCES_COPY = {
  title: "Sources",
  aftermath: "Aftermath",
  aftermathHint: "Cards made on this board",
  alwaysOn: "Always on",
  trackerHint: "Import a CSV export. Aftermath never connects to it.",
  import: "Import",
} as const;

/**
 * Where the board's cards come from: its own, and Jira or Linear through the CSV import (the
 * import dialog; nothing syncs). The sheet closes and the board's Import dialog opens.
 */
export function SourcesPane({ projectId }: { projectId: string }) {
  const sheet = useSettingsSheet();
  const importFrom = (tracker: TrackerSource): void => {
    sheet.close();
    openTicketImport(projectId, tracker);
  };
  return (
    <Section title={SOURCES_COPY.title} data-testid="board-settings-sources">
      <Row
        label={
          <span className="flex items-center gap-2.5">
            <SourceLogo source="aftermath" className="size-6 rounded-md" />
            {SOURCES_COPY.aftermath}
          </span>
        }
        hint={SOURCES_COPY.aftermathHint}
      >
        <span className="rounded-md bg-s3-fill px-2 py-0.5 text-ui-sm text-text-muted">{SOURCES_COPY.alwaysOn}</span>
      </Row>
      {TRACKER_SOURCES.map((t) => (
        <Row
          key={t}
          label={
            <span className="flex items-center gap-2.5">
              <SourceLogo source={t} className="size-6 rounded-md" />
              {BOARD_SOURCE_NAME[t]}
            </span>
          }
          hint={SOURCES_COPY.trackerHint}
        >
          <Button type="button" size="sm" variant="outline" data-testid="board-settings-source-import" data-source={t} onClick={() => importFrom(t)}>
            {SOURCES_COPY.import}
          </Button>
        </Row>
      ))}
    </Section>
  );
}
