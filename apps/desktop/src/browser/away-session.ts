import { randomUUID } from "node:crypto";
import type { SERVER_TO_SHELL, SHELL_TO_SERVER } from "@aftermath/contracts";
import { type Session, session, type WebContents } from "electron";
import { browserPartition, browserSession, hardenOnce } from "./session.js";

/*
 * Whose session a chat's Browser tabs have. A thread that works on another machine has its pages
 * chosen by the agent there, and `localhost` in them is that machine: such tabs share nothing with the
 * project's own (a partition per machine), and every connection they make goes through the server's
 * proxy (`packages/server/src/browser/away-routes.ts`), which refuses this Mac's servers and networks.
 * Whether a thread is away is the server's to say, not the window's; until it did, nothing is loaded.
 */

type Answer = Extract<SERVER_TO_SHELL, { type: "browser-route" }>;
export type AwayRoute = NonNullable<Answer["route"]>;

const ASK_AGAIN_MS = 1_000;
const ASK_TIMEOUT_MS = 10_000;

export interface RouteAsker {
  readonly ask: (threadId: string, projectId: string) => Promise<AwayRoute | null>;
  readonly answered: (answer: Answer) => void;
}

/** Asks the server over `post`: again while it restarts, and not for ever. */
export const makeRouteAsker = (post: (m: SHELL_TO_SERVER) => void): RouteAsker => {
  const waiting = new Map<string, (answer: Answer | null) => void>();
  return {
    ask: (threadId, projectId) =>
      new Promise((resolve, reject) => {
        const id = randomUUID();
        const say = (): void => post({ type: "browser-route-ask", id, threadId, projectId });
        const again = setInterval(say, ASK_AGAIN_MS);
        const over = setTimeout(() => waiting.get(id)?.(null), ASK_TIMEOUT_MS);
        waiting.set(id, (answer) => {
          clearInterval(again);
          clearTimeout(over);
          waiting.delete(id);
          if (answer?.ok === true) resolve(answer.route);
          else reject(new Error("the server did not say how this page may be reached"));
        });
        say();
      }),
    answered: (answer) => waiting.get(answer.id)?.(answer),
  };
};

interface Routed {
  readonly route: AwayRoute;
  readonly done: Promise<void>;
}
const routed = new WeakMap<Session, Routed>();

/** One address of each kind that Chromium would let past a proxy by itself, and a public one. */
const MUST_BE_ROUTED = ["http://localhost:3000/", "http://127.0.0.1/", "http://[::1]/", "http://169.254.169.254/", "https://192.168.1.1/", "https://example.com/", "wss://example.com/"];

const setRoute = async (ses: Session, route: AwayRoute): Promise<void> => {
  await ses.setProxy({ mode: "fixed_servers", proxyRules: `http://127.0.0.1:${route.port}`, proxyBypassRules: "<-loopback>" });
  await ses.clearAuthCache();
  await ses.closeAllConnections();
  for (const url of MUST_BE_ROUTED) {
    if ((await ses.resolveProxy(url)) !== `PROXY 127.0.0.1:${route.port}`) throw new Error("the browser session is not routed");
  }
};

/** The session of a project's tabs for the machine of `route`, once it is routed; rejects when it can't be. */
export const awaySession = async (projectId: string, route: AwayRoute): Promise<Session> => {
  const ses = hardenOnce(session.fromPartition(browserPartition(projectId, route.key)));
  const now = routed.get(ses);
  if (now === undefined || now.route.port !== route.port || now.route.username !== route.username || now.route.password !== route.password) {
    // After the one before it, which must not end last.
    const done = (now?.done ?? Promise.resolve()).catch(() => undefined).then(() => setRoute(ses, route));
    const next: Routed = { route, done };
    routed.set(ses, next);
    done.catch(() => {
      if (routed.get(ses) === next) routed.delete(ses);
    });
  }
  await routed.get(ses)!.done;
  return ses;
};

export const isAwaySession = (ses: Session): boolean => routed.has(ses);

/** The session of the chat's tabs. Rejects when it is not known: then nothing may be loaded. */
export const sessionFor = async (ask: RouteAsker["ask"], chatKey: string, projectId: string): Promise<Session> => {
  // A draft is this machine's until it is sent.
  const route = chatKey.startsWith("draft:") ? null : await ask(chatKey, projectId);
  return route === null ? browserSession(projectId) : awaySession(projectId, route);
};

/** What only a page of an away session needs: its proxy's sign-in, and no WebRTC beside the proxy. */
export const wireAway = (wc: WebContents): void => {
  wc.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  wc.on("login", (event, details, auth, callback) => {
    const route = routed.get(wc.session)?.route;
    if (!auth.isProxy || route === undefined || auth.host !== "127.0.0.1" || auth.port !== route.port) return;
    event.preventDefault();
    // Asked again: these were refused.
    if ((details as { firstAuthAttempt?: boolean }).firstAuthAttempt === false) callback();
    else callback(route.username, route.password);
  });
};
