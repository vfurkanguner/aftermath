import { describe, expect, test } from "vite-plus/test";
import { MERMAID_THEME_TOKENS, mermaidThemeVariables } from "./constants";

/* Mermaid diagrams take the live theme's tokens, so a light theme never gets a dark diagram. */

describe("mermaidThemeVariables", () => {
  test("every variable comes from a theme token, read from the live theme", () => {
    const daylight: Record<string, string> = { "--surface": " #ffffff", "--surface-2": "#ececee", "--text": "#1a1a1a", "--border": "#d4d4d8", "--text-muted": "#5c5c66", "--bg": "#fafafa" };
    const vars = mermaidThemeVariables((t) => daylight[t] ?? "");
    expect(vars).toEqual({
      background: "#ffffff",
      primaryColor: "#ececee",
      primaryTextColor: "#1a1a1a",
      primaryBorderColor: "#d4d4d8",
      lineColor: "#5c5c66",
      secondaryColor: "#ffffff",
      tertiaryColor: "#fafafa",
      dropShadow: "none",
    });
    for (const token of Object.values(MERMAID_THEME_TOKENS)) expect(token).toMatch(/^--/);
  });
});
