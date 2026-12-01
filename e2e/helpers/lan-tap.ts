import { readFileSync } from "node:fs";

/*
 * Phase 14 harness: the sniffer's view. `AFTERMATH_TEST_LAN_TAP=<file>` makes the LAN acceptor
 * append every raw byte it carries as one JSON line `{dir:"in"|"out", conn, b64}` (`in`: from the
 * peer, `out`: to it; `conn` numbers the accepted connections). A passive observer on the Wi-Fi
 * sees exactly these bytes.
 */

export type TapLine = { dir: "in" | "out"; conn: number; b64: string };

/** Every line recorded so far (an absent file reads as none; a torn last line is skipped). */
export function tapLines(file: string): TapLine[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out: TapLine[] = [];
  for (const line of text.split("\n")) {
    if (line === "") continue;
    try {
      const parsed = JSON.parse(line) as TapLine;
      if ((parsed.dir === "in" || parsed.dir === "out") && Number.isInteger(parsed.conn) && typeof parsed.b64 === "string") out.push(parsed);
    } catch {
      // a line still being written
    }
  }
  return out;
}

/** The bytes of each connection, per direction, in arrival order. */
export function tapConnections(file: string): Map<number, { in: Buffer; out: Buffer }> {
  const byConn = new Map<number, { in: Buffer[]; out: Buffer[] }>();
  for (const line of tapLines(file)) {
    const entry = byConn.get(line.conn) ?? { in: [], out: [] };
    entry[line.dir].push(Buffer.from(line.b64, "base64"));
    byConn.set(line.conn, entry);
  }
  const out = new Map<number, { in: Buffer; out: Buffer }>();
  for (const [conn, e] of byConn) out.set(conn, { in: Buffer.concat(e.in), out: Buffer.concat(e.out) });
  return out;
}

/** The connection whose inbound bytes begin with `requestLine` (e.g. `GET /hello?c=… HTTP/1.1`). */
export function tapConnectionFor(file: string, requestLine: string): { in: Buffer; out: Buffer } | undefined {
  for (const conn of tapConnections(file).values()) if (conn.in.toString("latin1").startsWith(requestLine)) return conn;
  return undefined;
}
