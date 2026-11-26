import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ARTIFACT_DIR, resetRecords } from "./report";

export default function globalSetup(): void {
  resetRecords();
  mkdirSync(ARTIFACT_DIR, { recursive: true });
  // Stale PNGs from an earlier run would masquerade as fresh evidence.
  for (const f of readdirSync(ARTIFACT_DIR)) rmSync(join(ARTIFACT_DIR, f), { force: true });
}
