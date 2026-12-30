// Must stay the first import: it captures the preload's diagnostics flag before any other code runs.
import "./diagnostics-gate";
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app";
import { AppErrorPanel, ErrorBoundary, errorTag } from "./components/error-boundary";
import { installDiagnostics } from "./diagnostics";
import { OS } from "./lib/os";
import { initFonts } from "./settings/fonts";
import { initTheme } from "./settings/theme";
import { dismissLaunchScreen, installLaunchDiagnostics } from "./launch/launch-screen";
import { BOOTED_FLAG } from "./launch/launch-markup";
import "dockview-react/dist/styles/dockview.css";
import "./dock/dock.css";
import "./styles.css";

/** The app never got ready: the launch screen goes (an effect, not a side effect of render), the error panel shows. */
function AppFailed({ reset }: { reset: () => void }) {
  useEffect(dismissLaunchScreen, []);
  return <AppErrorPanel reset={reset} />;
}

const root = document.getElementById("root");
if (!root) throw new Error("#root missing");
document.documentElement.dataset.os = OS;
installDiagnostics();
installLaunchDiagnostics();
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
    <ErrorBoundary
      scope="app"
      fallback={(reset) => <AppFailed reset={reset} />}
    >
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
// The entry ran: from here the app shows its own failures (the launch screen's error guard stands down).
(window as unknown as Record<string, unknown>)[BOOTED_FLAG] = true;
