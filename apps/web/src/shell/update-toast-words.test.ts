import { describe, expect, test } from "vite-plus/test";
import { releaseNotesUrl, updateToastView } from "./update-toast-words";

const MB = 1024 * 1024;

describe("updateToastView", () => {
  test("no toast without a release, or before its download", () => {
    expect(updateToastView(undefined, "0.0.14")).toBeNull();
    expect(updateToastView({ state: "idle" }, "0.0.14")).toBeNull();
    expect(updateToastView({ state: "available", version: "0.0.15" }, "0.0.14")).toBeNull();
    expect(updateToastView({ state: "installing", version: "0.0.15" }, "0.0.14")).toBeNull();
  });

  test("downloading: the megabytes and the share, once known", () => {
    expect(updateToastView({ state: "downloading", version: "0.0.15" }, "0.0.14")?.progress).toBeUndefined();
    expect(updateToastView({ state: "downloading", version: "0.0.15", received: 74 * MB, total: 120 * MB }, "0.0.14")).toMatchObject({
      title: "Downloading Aftermath 0.0.15",
      progress: { percent: 62, text: "74 of 120 MB" },
    });
  });

  test("ready, waiting and failed", () => {
    expect(updateToastView({ state: "available", version: "0.0.15", downloaded: true }, "0.0.14")).toMatchObject({ kind: "ready", title: "Aftermath 0.0.15 is ready" });
    expect(updateToastView({ state: "waiting", version: "0.0.15" }, "0.0.14")?.kind).toBe("waiting");
    expect(updateToastView({ state: "failed", version: "0.0.15", cause: "download", message: "ECONNRESET" }, "0.0.14")).toMatchObject({
      title: "The update didn’t download",
      text: "The connection dropped. You still have 0.0.14 and nothing changed.",
      details: "ECONNRESET",
    });
    expect(updateToastView({ state: "failed", version: "0.0.15", cause: "verify" }, "0.0.14")?.title).toBe("The update didn’t pass its check");
  });

  test("What's new opens the release's own page", () => {
    expect(releaseNotesUrl("0.0.15")).toBe("https://github.com/vfurkanguner/aftermath/releases/tag/v0.0.15");
  });
});
