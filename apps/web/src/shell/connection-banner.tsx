export function ConnectionBanner() {
  return (
    <div
      data-testid="connection-banner"
      role="alert"
      className="w-full bg-surface-2 px-4 py-2 text-center text-sm text-danger"
    >
      Disconnected from the Aftermath server — retrying…
    </div>
  );
}
