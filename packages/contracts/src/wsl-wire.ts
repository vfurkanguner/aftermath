/*
 * Windows: the desktop app and its server, which runs in Windows' own Linux (WSL), talk over a pipe.
 * One line per message, marked, so nothing a program prints there can be taken for one.
 */

const WIRE_MARK = "\u001eaftermath ";

/** The desktop's first line; the server config follows as any later message. */
export interface WslStart {
  /** Set in the server's environment (the version and the like). */
  readonly env: Readonly<Record<string, string>>;
  /** The data folder's name (`Aftermath`, `Aftermath Dev`), in that Linux's own place for data. */
  readonly dataFolder: string;
}

/** The desktop's `kill()`: the server closes as it does on SIGTERM. */
export const WSL_KILL = "aftermath-kill";

/** A message as one line. JSON: the two ends are different builds of V8, so neither reads the other's own format. */
export const encodeWire = (message: unknown): string => WIRE_MARK + JSON.stringify(message);

/** The message of a line; undefined when the line is not one. */
export const decodeWire = (line: string): unknown => {
  const at = line.indexOf(WIRE_MARK);
  if (at < 0) return undefined;
  try {
    return JSON.parse(line.slice(at + WIRE_MARK.length)) as unknown;
  } catch {
    return undefined;
  }
};
