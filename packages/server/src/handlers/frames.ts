import { FrameRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { HtmlRenders } from "../frames/html-renders.js";

/** HTML render grants (spec 2026-12-07). The HTML text and paths are never logged here. */
export const frameHandlersLayer = FrameRpcs.toLayer(
  Effect.gen(function* () {
    const renders = yield* HtmlRenders;
    return {
      GrantHtmlRender: ({ threadId, path }) => renders.grantFile(threadId, path),
      GrantHtmlBlock: ({ threadId, html }) => renders.grantBlock(threadId, html),
    };
  }),
);
