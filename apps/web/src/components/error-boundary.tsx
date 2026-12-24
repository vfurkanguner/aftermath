import { Component, type ErrorInfo, type ReactNode } from "react";

/** A thrown value's tag (`_tag`) or error name, never its message: messages can carry data. */
export const errorTag = (error: unknown): string => {
  if (typeof error === "object" && error !== null) {
    if ("_tag" in error) return String((error as { _tag: unknown })._tag);
    if (error instanceof Error) return error.name;
  }
  return typeof error;
};

/**
 * Catches a render error below it and shows `fallback` instead of unmounting the whole root.
 * It logs only the error's tag. `reset` renders the children again.
 */
export class ErrorBoundary extends Component<
  { scope: string; fallback: (reset: () => void, error: unknown) => ReactNode; children: ReactNode },
  { failed: boolean; error?: unknown }
> {
  override state: { failed: boolean; error?: unknown } = { failed: false };

  static getDerivedStateFromError(error: unknown): { failed: boolean; error: unknown } {
    return { failed: true, error };
  }

  override componentDidCatch(error: unknown, _info: ErrorInfo): void {
    console.warn(`[aftermath] ${this.props.scope} render failed:`, errorTag(error));
  }

  reset = (): void => this.setState({ failed: false, error: undefined });

  override render(): ReactNode {
    return this.state.failed ? this.props.fallback(this.reset, this.state.error) : this.props.children;
  }
}

/** The whole window's fallback: the app never goes white on a render error. */
export function AppErrorPanel({ reset }: { reset: () => void }) {
  return (
    <div
      data-testid="app-error"
      role="alert"
      className="flex h-full w-full flex-col items-center justify-center gap-3 bg-bg px-6 text-center text-text"
    >
      <p className="text-[15px] font-medium">Something went wrong</p>
      <p className="max-w-[420px] text-[13px] text-text-muted">
        Part of the window failed to draw. Your threads and projects are safe.
      </p>
      <div className="flex gap-2">
        <button
          type="button"
          data-testid="app-error-retry"
          onClick={reset}
          className="h-8 rounded-md bg-surface-2 px-3 text-[13px] hover:bg-surface"
        >
          Try again
        </button>
        <button
          type="button"
          data-testid="app-error-reload"
          onClick={() => window.location.reload()}
          className="h-8 rounded-md border border-border px-3 text-[13px] hover:bg-surface"
        >
          Reload window
        </button>
      </div>
    </div>
  );
}
