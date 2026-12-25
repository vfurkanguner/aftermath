import type { ChatPathInfo } from "@aftermath/contracts";
import { createContext } from "react";

/*
 * What stands in the guest's build (`vite.guest.config.ts`) for the app modules the shared markdown
 * imports: `dock/panel-openers`, `frames/html-render`, `markdown/local-lookups` and
 * `side/editor/open-later`. A guest has no terminal, editor, renders or files of this Mac.
 */
export const PathScopeContext = createContext<null>(null);
export const useChatPath = (): ChatPathInfo | undefined => undefined;
export const useCommandsKnown = (): boolean | undefined => undefined;
export const openChatPath = (): void => undefined;
export const runInTerminal = (): Promise<boolean> => Promise.resolve(false);
export const HtmlRenderToggle = (): null => null;
export const openInEditorLater = (): void => undefined;
