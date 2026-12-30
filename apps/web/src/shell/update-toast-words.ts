import { RELEASES_REPO, type ReleaseUpdateView } from "@aftermath/contracts";

/*
 * What the update toast says (pure), from the state the host publishes (`releaseUpdate`). Null: no
 * toast (up to date, a dev run, or an update found and about to download).
 */

export interface UpdateToastView {
  readonly kind: "ready" | "by-hand" | "downloading" | "failed" | "waiting";
  readonly version: string;
  readonly title: string;
  readonly text: string;
  /** `downloading`, once the size is known: "74 of 120 MB" and its share. */
  readonly progress?: { readonly percent: number; readonly text: string };
  /** `failed`: the whole reason, behind Details. */
  readonly details?: string;
}

const MB = 1024 * 1024;
const FAILED = {
  download: ["The update didn’t download", "The connection dropped."],
  verify: ["The update didn’t pass its check", "The file isn’t the one Aftermath released, so it was deleted."],
  install: ["The update didn’t install", "Aftermath couldn’t restart into it."],
} as const;

export const releaseNotesUrl = (version: string): string => `https://github.com/${RELEASES_REPO}/releases/tag/v${version}`;

export const updateToastView = (view: ReleaseUpdateView | undefined, current: string | undefined): UpdateToastView | null => {
  const version = view?.version;
  if (view === undefined || version === undefined) return null;
  switch (view.state) {
    case "available":
      if (view.byHand === true) return { kind: "by-hand", version, title: `Aftermath ${version} is out`, text: "Download it and install it over this one." };
      return view.downloaded === true
        ? { kind: "ready", version, title: `Aftermath ${version} is ready`, text: "Your threads and running cards continue after the restart." }
        : null;
    case "downloading": {
      const { received, total } = view;
      const progress =
        received === undefined || total === undefined || total <= 0
          ? undefined
          : { percent: Math.min(100, Math.round((received / total) * 100)), text: `${Math.round(received / MB)} of ${Math.round(total / MB)} MB` };
      return { kind: "downloading", version, title: `Downloading Aftermath ${version}`, text: "You can keep working.", ...(progress === undefined ? {} : { progress }) };
    }
    case "waiting":
      return { kind: "waiting", version, title: `Aftermath ${version} is ready`, text: "It restarts by itself once the running work is done." };
    case "failed": {
      const [title, why] = FAILED[view.cause ?? "download"];
      const still = current === undefined ? "Nothing changed." : `You still have ${current} and nothing changed.`;
      return { kind: "failed", version, title, text: `${why} ${still}`, ...(view.message === undefined ? {} : { details: view.message }) };
    }
    default:
      return null;
  }
};
