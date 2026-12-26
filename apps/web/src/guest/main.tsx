import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AppErrorPanel, ErrorBoundary } from "@/components/error-boundary";
import { TooltipProvider } from "@/components/ui/tooltip";
import { type ThemeId, THEMES } from "@/settings/theme-list";
import { copyWithoutClipboard } from "./clipboard";
import { GuestApp } from "./guest-app";
import { makeGuestSession } from "./guest-client";
import "@/styles.css";
import "@/chat/composer.css";
import "./guest.css";

/** The app's look, in the guest's own light or dark. */
const followScheme = (): void => {
  const light = window.matchMedia("(prefers-color-scheme: light)");
  const apply = (): void => {
    const id: ThemeId = light.matches ? "daylight" : "graphite";
    document.documentElement.dataset.theme = id;
    document.documentElement.dataset.scheme = THEMES.find((t) => t.id === id)!.scheme;
  };
  apply();
  light.addEventListener("change", apply);
};

followScheme();
copyWithoutClipboard();
const session = makeGuestSession(location.pathname.split("/").pop() ?? "");
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary scope="app" fallback={(reset) => <AppErrorPanel reset={reset} />}>
      <TooltipProvider>
        <GuestApp session={session} />
      </TooltipProvider>
    </ErrorBoundary>
  </StrictMode>,
);
