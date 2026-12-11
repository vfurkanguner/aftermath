import type { BoardReport } from "@aftermath/contracts";
import { Cause, Duration, Effect, Semaphore } from "effect";
import { type ReportNoticeEntry, reportNotice } from "../kanban/board-report.js";

/*
 * Metrics 2: the daily reports' one notification. Every project's report task fires at 09:00, so
 * one tick makes several reports: the first opens a window of `windowMs`, the ones made in it join
 * it (a project's newer report replacing its older one), and at its end one notification goes out
 * for all of them ("Aftermath: 6 merged, 1 stuck"), to the Mac and to the owner's iPhone. A report
 * after the window opens the next one.
 */

/** Reports made this close together are one notification. */
export const REPORT_COALESCE_MS = 5_000;

/** What the batch hands on: the notification's text and the projects it covers. */
export interface ReportNoticeOut {
  readonly title: string;
  readonly body: string;
  readonly projectIds: ReadonlyArray<string>;
}

/** The batch itself, pure: `add` says whether it opened a window; `take` empties it. */
export class ReportBatch {
  private readonly entries = new Map<string, ReportNoticeEntry>();

  /** True: the batch was empty (the caller arms the window's timer). */
  add(entry: ReportNoticeEntry): boolean {
    const opened = this.entries.size === 0;
    // A project's newer report replaces its older one (its order kept: the first to come).
    this.entries.set(entry.report.projectId, entry);
    return opened;
  }

  /** The batch's notification (null: empty), and the batch emptied. */
  take(): ReportNoticeOut | null {
    if (this.entries.size === 0) return null;
    const entries = [...this.entries.values()];
    this.entries.clear();
    return { ...reportNotice(entries), projectIds: entries.map((e) => e.report.projectId) };
  }

  get size(): number {
    return this.entries.size;
  }
}

export interface ReportNoticesDeps {
  readonly projectName: (projectId: string) => Effect.Effect<string | undefined>;
  readonly send: (notice: ReportNoticeOut) => Effect.Effect<void>;
  readonly windowMs: number;
  readonly log: (line: string) => Effect.Effect<void>;
}

/** `add(report)`: joins the open window (or opens one); its end sends the one notification. Never fails. */
export const makeReportNotices = (deps: ReportNoticesDeps) =>
  Effect.gen(function* () {
    const batch = new ReportBatch();
    const lock = yield* Semaphore.make(1);
    const flush = Semaphore.withPermit(lock, Effect.sync(() => batch.take())).pipe(
      Effect.flatMap((notice) => (notice === null ? Effect.void : deps.send(notice))),
    );
    const add = (report: BoardReport): Effect.Effect<void> =>
      Effect.gen(function* () {
        const projectName = yield* deps.projectName(report.projectId);
        const opened = yield* Semaphore.withPermit(lock, Effect.sync(() => batch.add({ report, projectName })));
        if (opened) yield* Effect.forkDetach(Effect.sleep(Duration.millis(deps.windowMs)).pipe(Effect.andThen(flush)));
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause as Cause.Cause<never>) : deps.log("report notice failed"),
        ),
      );
    return { add, flush, pending: () => batch.size };
  });
