import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app";
import "dockview-react/dist/styles/dockview.css";
import "./dock/dock.css";
import "./styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("#root missing");
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
