import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/*
 * The fake Cloudflare Email Sending API (amendment 2026-12-10): a loopback server the app's magic
 * links and test mails go to (`AFTERMATH_TEST_EMAIL_API`), answering the REST API's shape. It keeps
 * each mail (to, subject, text) and the bearer token it came with, so a test can open the link and
 * check the token was the saved one. No real email is ever sent.
 */

export type FakeMail = { to: string; subject: string; text: string; token: string; accountId: string };

export type FakeEmailApi = {
  /** `http://127.0.0.1:<port>/client/v4`: the API base the app is pointed at. */
  base: string;
  mails(): FakeMail[];
  /** Every request path it got (for the "no network when off" check). */
  requests(): string[];
  /** The sign-in link in the `n`th mail (1-based). */
  linkIn(n: number): string;
  close(): Promise<void>;
};

const SEND = /^\/client\/v4\/accounts\/([^/]+)\/email\/sending\/send$/;
const LINK = /http:\/\/localhost:\d+\/\S+/;

export async function startFakeEmailApi(): Promise<FakeEmailApi> {
  const mails: FakeMail[] = [];
  const seen: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? "").split("?")[0] ?? "";
    seen.push(path);
    const match = SEND.exec(path);
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.method !== "POST" || match === null) {
        res.writeHead(404);
        res.end(JSON.stringify({ success: false, errors: [{ code: 7003, message: "No route" }], result: null }));
        return;
      }
      const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { to: string; subject: string; text: string };
      mails.push({ to: body.to, subject: body.subject, text: body.text, token, accountId: decodeURIComponent(match[1]!) });
      res.writeHead(200);
      res.end(JSON.stringify({ success: true, errors: [], messages: [], result: { delivered: [body.to], permanent_bounces: [], queued: [] } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}/client/v4`,
    mails: () => [...mails],
    requests: () => [...seen],
    linkIn: (n) => {
      const mail = mails[n - 1];
      const link = mail === undefined ? null : LINK.exec(mail.text);
      if (link === null) throw new Error(`fake email: no link in mail ${n}`);
      return link[0];
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
