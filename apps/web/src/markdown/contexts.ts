import { createContext } from "react";

/**
 * Lightweight markdown contexts kept free of `streamdown` so `Turn` can provide them without
 * pulling the markdown parser into the initial boot bundle.
 */
export const ReaderJumpContext = createContext<((from: Element) => void) | null>(null);
/** The pages a reply rests on, by address (`sourceKey`): a link to one shows its card's number. */
export const SourceNumbersContext = createContext<ReadonlyMap<string, number> | null>(null);
/** One page, however it was written: no fragment, no slash at the end. */
export const sourceKey = (url: string): string => url.replace(/#.*$/, "").replace(/\/+$/, "");
export const CodeRunThreadContext = createContext<string | null>(null);
