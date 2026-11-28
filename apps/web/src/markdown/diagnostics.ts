/*
 * Rich-markdown diagnostics (phase 10), counts only: mermaid renders since start, and those
 * started while their turn was still streaming (must stay 0). Zero in wave A; T2 owns this file
 * and keeps the counters.
 */

const counters = { mermaidRenders: 0, mermaidRendersWhileStreaming: 0 };

/** Diagnostics: mermaid renders since start, and those run while the turn streamed. */
export const markdownDiagnostics = (): {
  mermaidRenders: number;
  mermaidRendersWhileStreaming: number;
} => ({
  mermaidRenders: counters.mermaidRenders,
  mermaidRendersWhileStreaming: counters.mermaidRendersWhileStreaming,
});
