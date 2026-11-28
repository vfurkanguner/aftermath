import { resetPhase } from "./report";

const PHASES = ["phase-1", "phase-2", "phase-3", "phase-4", "phase-4b", "phase-5", "phase-5b", "phase-6"];
const LIVE_PHASE = "live";

export default function globalSetup(): void {
  const live = process.env.AFTERMATH_LIVE_CLAUDE === "1";
  for (const phase of live ? [...PHASES, LIVE_PHASE] : PHASES) resetPhase(phase);
}
