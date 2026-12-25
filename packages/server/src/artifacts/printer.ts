import { randomUUID } from "node:crypto";
import type { PrintPaper, SERVER_TO_SHELL, SHELL_TO_SERVER } from "@aftermath/contracts";

/*
 * Pages made into PDFs by the desktop main, whose hidden window prints them (`desktop/print.ts`):
 * one `print-page` over the shell port, answered by one `print-result` of the same id.
 */

const TIMEOUT_MS = 45_000;

export interface PagePrinter {
  /** The PDF of the page at `url` (a frame grant); null when it could not be made. */
  readonly run: (url: string, paper: PrintPaper) => Promise<Uint8Array | null>;
  /** Feeds the main's messages in; anything but a `print-result` is ignored. */
  readonly onMessage: (message: SHELL_TO_SERVER) => void;
}

export const makePagePrinter = (post: (message: SERVER_TO_SHELL) => void, timeoutMs = TIMEOUT_MS): PagePrinter => {
  const pending = new Map<string, (pdf: string | null) => void>();
  return {
    run: async (url, paper) => {
      const id = randomUUID();
      const pdf = await new Promise<string | null>((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          resolve(null);
        }, timeoutMs);
        pending.set(id, (made) => {
          clearTimeout(timer);
          pending.delete(id);
          resolve(made);
        });
        post({ type: "print-page", id, url, paper });
      });
      return pdf === null ? null : Buffer.from(pdf, "base64");
    },
    onMessage: (message) => {
      if (message.type === "print-result") pending.get(message.id)?.(message.pdf);
    },
  };
};
