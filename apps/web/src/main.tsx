// Must stay the first import: it captures the preload's diagnostics flag before any other code runs.
import "./diagnostics-gate";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app";
import { AppErrorPanel, ErrorBoundary, errorTag } from "./components/error-boundary";
import { installDiagnostics } from "./diagnostics";
import { initFonts } from "./settings/fonts";
import { initTheme } from "./settings/theme";
import "dockview-react/dist/styles/dockview.css";
import "./dock/dock.css";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("#root missing");
installDiagnostics();
initTheme();
initFonts();
// React's own reports print the error and its message, which can carry project data (a patch
// line, a path): log the tag only.
const logTag = (kind: string) => (error: unknown) => console.warn(`[aftermath] ${kind}:`, errorTag(error));
createRoot(root, {
  onCaughtError: logTag("render error caught"),
  onUncaughtError: logTag("render error"),
  onRecoverableError: logTag("recoverable render error"),
}).render(
  <StrictMode>
    <ErrorBoundary scope="app" fallback={(reset) => <AppErrorPanel reset={reset} />}>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
