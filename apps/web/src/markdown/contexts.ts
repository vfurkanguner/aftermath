import { createContext } from "react";

/**
 * Lightweight markdown contexts kept free of `streamdown` so `Turn` can provide them without
 * pulling the markdown parser into the initial boot bundle.
 */
export const ReaderJumpContext = createContext<((from: Element) => void) | null>(null);
export const CodeRunThreadContext = createContext<string | null>(null);
