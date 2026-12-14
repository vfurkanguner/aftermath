import { statfs } from "node:fs/promises";
import { cpus, freemem, loadavg, totalmem } from "node:os";
import { type AgentAuthSummary, HEALTH_LIMITS, type HealthNotice, type HostHealth } from "@aftermath/contracts";

/*
 * Health notices (Cloud 2): memory, disk and overload, from what a machine's own server measures.
 * Only what needs the owner is a notice; a healthy machine has none.
 */

const GB = 1024 ** 3;
const gb = (bytes: number): string => `${(bytes / GB).toFixed(1)} GB`;
const pct = (x: number): string => `${Math.round(x * 100)}%`;

export const healthNotices = (h: HostHealth): HealthNotice[] => {
  const notices: HealthNotice[] = [];
  if (h.memTotal > 0) {
    const used = 1 - h.memFree / h.memTotal;
    if (used >= HEALTH_LIMITS.memoryWarn)
      notices.push({ kind: "memory", level: used >= HEALTH_LIMITS.memoryCritical ? "critical" : "warn", text: `Memory ${pct(used)} used` });
  }
  if (h.diskFree !== null && h.diskTotal !== null && h.diskTotal > 0 && h.diskFree < HEALTH_LIMITS.diskWarnBytes)
    notices.push({ kind: "disk", level: h.diskFree < HEALTH_LIMITS.diskCriticalBytes ? "critical" : "warn", text: `Disk ${gb(h.diskFree)} free` });
  const cores = Math.max(1, h.cores);
  const perCore = h.load1 / cores;
  if (perCore >= HEALTH_LIMITS.loadWarnPerCore)
    notices.push({
      kind: "overload",
      level: perCore >= HEALTH_LIMITS.loadCriticalPerCore ? "critical" : "warn",
      text: `Load ${h.load1.toFixed(1)} on ${cores} cores`,
    });
  if (h.agentAuth?.state === "needed")
    notices.push({ kind: "agent-sign-in", level: "critical", text: `Agent sign-in needed${h.agentAuth.fix === null ? "" : `: ${h.agentAuth.fix}`}` });
  return notices;
};

/** This machine's own health; `dataDir` is the volume whose free space counts. */
export const measureHealth = async (dataDir: string, agentAuth?: () => Promise<AgentAuthSummary | undefined>): Promise<HostHealth> => {
  const auth = agentAuth === undefined ? undefined : await agentAuth().catch(() => undefined);
  const disk = await statfs(dataDir).then(
    (s) => ({ diskFree: s.bavail * s.bsize, diskTotal: s.blocks * s.bsize }),
    () => ({ diskFree: null, diskTotal: null }),
  );
  return {
    memTotal: totalmem(),
    memFree: freemem(),
    ...disk,
    load1: loadavg()[0] ?? 0,
    cores: cpus().length,
    ...(auth === undefined ? {} : { agentAuth: auth }),
  };
};
