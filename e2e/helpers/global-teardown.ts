import { LIVE_PHASES } from "./global-setup";
import { phasesWithRecords, writePhaseReport } from "./report";

/**
 * After every worker of a lane has exited: rewrite each phase's report.json from all its records
 * (this lane's and an earlier lane's of the same run), in the serial run's order. The specs'
 * `afterAll` writes race between parallel workers; this one write is the last and complete one.
 */
export default function globalTeardown(): void {
  for (const phase of phasesWithRecords(LIVE_PHASES())) writePhaseReport(phase);
}
