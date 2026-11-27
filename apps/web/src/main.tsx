// Must stay the first import: it captures the preload's diagnostics flag before any other code runs.
import "./diagnostics-gate";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app";
import { installDiagnostics } from "./diagnostics";
import "dockview-react/dist/styles/dockview.css";
import "./dock/dock.css";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("#root missing");
installDiagnostics();
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
