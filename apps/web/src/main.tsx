import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app";
import { installDiagnostics } from "./diagnostics";
import "dockview-react/dist/styles/dockview.css";
import "./dock/dock.css";
import "./styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("#root missing");
installDiagnostics();
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
