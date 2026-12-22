import { REMOTE_WS_MAX_PAYLOAD_BYTES, RPC_PATH } from "@aftermath/contracts";
import WebSocket from "ws";
import type { HostLink } from "./link-manager.js";

/*
 * Settings › Organization: the projects of one of the team's hosts, read once over this Mac's
 * paired link (a proven connection, a signed upgrade, the host's `WatchWorkspace`, its first view,
 * then closed). What the owner's invite dialog offers: a grant names a project of a team host by
 * its id there. The host answers as it answers this Mac's device (its own access rules apply).
 */

export interface HostProject {
  readonly projectId: string;
  readonly name: string;
}

const REQUEST_ID = "1";
export const HOST_PROJECTS_TIMEOUT_MS = 10_000;

const bracket = (address: string): string => (address.includes(":") ? `[${address}]` : address);

/** The projects in a `WatchWorkspace` view (anything malformed or the built-in General workspace is left out). */
export const projectsOfView = (view: unknown): HostProject[] => {
  const projects = (view as { projects?: unknown } | null)?.projects;
  if (!Array.isArray(projects)) return [];
  return projects.flatMap((p) => {
    const project = (p as { project?: { id?: unknown; name?: unknown; kind?: unknown } } | null)?.project;
    if (project?.kind === "general") return [];
    return typeof project?.id === "string" && typeof project.name === "string" ? [{ projectId: project.id, name: project.name }] : [];
  });
};

/** The host's projects, or undefined when it could not be reached or refused. */
export const readHostProjects = (link: HostLink, timeoutMs: number = HOST_PROJECTS_TIMEOUT_MS): Promise<HostProject[] | undefined> =>
  new Promise((resolve) => {
    let done = false;
    let ws: WebSocket | undefined;
    const finish = (value: HostProject[] | undefined) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ws?.close();
      resolve(value);
    };
    const timer = setTimeout(() => {
      ws?.terminate();
      finish(undefined);
    }, timeoutMs);
    link.verifiedSocket().then(
      ({ socket, route }) => {
        if (done) return void socket.destroy();
        ws = new WebSocket(`ws://${bracket(route.address)}:${route.port}${RPC_PATH}`, {
          createConnection: (() => socket) as never,
          headers: link.signedHeaders("GET", RPC_PATH),
          perMessageDeflate: false,
          maxPayload: REMOTE_WS_MAX_PAYLOAD_BYTES,
        });
        ws.once("unexpected-response", (_req, res) => {
          res.resume();
          socket.destroy();
          finish(undefined);
        });
        ws.once("error", () => finish(undefined));
        ws.once("close", () => finish(undefined));
        ws.once("open", () => ws?.send(JSON.stringify({ _tag: "Request", id: REQUEST_ID, tag: "WatchWorkspace", payload: {}, headers: [] })));
        ws.on("message", (data) => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(String(data));
          } catch {
            return;
          }
          for (const raw of Array.isArray(parsed) ? parsed : [parsed]) {
            const m = raw as { _tag?: string; requestId?: string; values?: unknown[] };
            if (m._tag === "Ping") ws?.send(JSON.stringify({ _tag: "Pong" }));
            if (m._tag === "Chunk" && m.requestId === REQUEST_ID && (m.values?.length ?? 0) > 0) return finish(projectsOfView(m.values![0]));
            if (m._tag === "Exit" && m.requestId === REQUEST_ID) return finish(undefined);
          }
        });
      },
      () => finish(undefined),
    );
  });
