import { randomUUID } from "node:crypto";
import type { PrintPaper, SERVER_TO_SHELL, SHELL_TO_SERVER } from "@aftermath/contracts";

/*
 * Pages made into PDFs and pictures by the desktop main, in a page of no window (`desktop/print.ts`):
 * one `print-page` or `draw-page` over the shell port, answered by one result of the same id.
 */

const TIMEOUT_MS = 45_000;

/** A picture of a page, or of the element at `selector`; no `height`: the page's own. */
export interface Drawing {
  readonly as: "png" | "svg";
  readonly width: number;
  readonly height: number | null;
  readonly selector: string | null;
  /** Pixels to a CSS pixel. */
  readonly scale: number;
  /** Nothing behind the page. */
  readonly clear?: boolean;
}

export interface PagePrinter {
  /** The PDF of the page at `url` (a frame grant); null when it could not be made. */
  readonly run: (url: string, paper: PrintPaper) => Promise<Uint8Array | null>;
  readonly draw: (url: string, drawing: Drawing) => Promise<Uint8Array | null>;
  /** Feeds the main's messages in; anything but a result is ignored. */
  readonly onMessage: (message: SHELL_TO_SERVER) => void;
}

export const makePagePrinter = (post: (message: SERVER_TO_SHELL) => void, timeoutMs = TIMEOUT_MS): PagePrinter => {
  const pending = new Map<string, (made: string | null) => void>();
  const ask = (message: (id: string) => SERVER_TO_SHELL): Promise<string | null> => {
    const id = randomUUID();
    return new Promise((resolve) => {
      const done = (made: string | null): void => {
        clearTimeout(timer);
        pending.delete(id);
        resolve(made);
      };
      const timer = setTimeout(() => done(null), timeoutMs);
      pending.set(id, done);
      post(message(id));
    });
  };
  return {
    run: async (url, paper) => {
      const pdf = await ask((id) => ({ type: "print-page", id, url, paper }));
      return pdf === null ? null : Buffer.from(pdf, "base64");
    },
    draw: async (url, drawing) => {
      const drawn = await ask((id) => ({ type: "draw-page", id, url, ...drawing }));
      return drawn === null ? null : Buffer.from(drawn, drawing.as === "png" ? "base64" : "utf8");
    },
    onMessage: (message) => {
      if (message.type === "print-result") pending.get(message.id)?.(message.pdf);
      else if (message.type === "draw-result") pending.get(message.id)?.(message.drawn);
    },
  };
};
