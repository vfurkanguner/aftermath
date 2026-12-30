import type { SetupPage, SetupStep } from "./wsl-setup.js";

/* Windows' first start (`Windows-setup`, `Windows-setting-up`, `Windows-restart` on the canvas): plain documents, as the app's page needs the server that is not there yet. */

const MARK =
  '<svg class="mark" aria-hidden="true" viewBox="256 380 512 350" fill="none" stroke="currentColor" stroke-linecap="round"><path d="M352 560 A160 160 0 0 1 672 560" stroke-width="40"/><path d="M276 560 H748" stroke-width="40"/><path d="M372 640 H652" stroke-width="32" stroke-opacity="0.6"/><path d="M444 708 H580" stroke-width="28" stroke-opacity="0.3"/><path d="M440 560 A72 72 0 0 1 584 560 Z" fill="currentColor" stroke="none"/></svg>';
const CHECK =
  '<svg width="15" height="15" fill="currentColor" viewBox="0 0 256 256"><path d="M229.66,77.66l-128,128a8,8,0,0,1-11.32,0l-56-56a8,8,0,0,1,11.32-11.32L96,188.69,218.34,66.34a8,8,0,0,1,11.32,11.32Z"/></svg>';

const STEPS: ReadonlyArray<readonly [SetupStep, string]> = [
  ["linux", "Linux"],
  ["server", "Aftermath"],
  ["tools", "Git and the sandbox"],
];

const escape = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export interface PageColors {
  readonly background: string;
  readonly text: string;
}

/** `page` as a document; its buttons lead to `actionUrl` and their action, which the navigation guard takes. */
export const setupPageHtml = (page: SetupPage, { background, text }: PageColors, actionUrl: string): string => {
  const mix = (share: number) => `color-mix(in srgb,${text} ${share}%,transparent)`;
  const button = (action: string, label: string, main = true) => `<a class="${main ? "main" : ""}" href="${actionUrl}${action}">${label}</a>`;
  const [title, sub, body] = ((): [string, string, string] => {
    switch (page.page) {
      case "ask":
        return [
          "Set up Linux on this PC",
          "Aftermath runs your agents in Linux, inside Windows. Microsoft provides it, and it is free.",
          `<nav>${button("setup", "Set up")}</nav><p class="foot" role="status">${escape(page.note ?? "Windows asks for your permission")}</p>`,
        ];
      case "working": {
        const at = STEPS.findIndex(([id]) => id === page.step);
        const rows = STEPS.map(([, label], i) => {
          const [icon, says] = i < at ? [CHECK, "done"] : i === at ? ['<span class="spin"></span>', "in progress"] : ['<span class="dot"></span>', "next"];
          return `<li class="${i > at ? "next" : ""}"${i === at ? ' aria-current="step"' : ""}><i aria-hidden="true">${icon}</i>${label}<span class="sr">, ${says}</span></li>`;
        });
        return ["Setting up", "This takes a few minutes, once.", `<ol>${rows.join("")}</ol>`];
      }
      case "restart":
        return [
          "Restart to finish",
          "Linux is installed. Windows turns it on when it restarts, and Aftermath opens again by itself.",
          `<nav>${button("restart-pc", "Restart now")}${button("later", "Later", false)}</nav>`,
        ];
      case "failed":
        return ["The setup stopped", "Nothing is lost. It goes on from here.", `<pre>${escape(page.why)}</pre><nav>${button("retry", "Try again")}</nav>`];
    }
  })();
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Aftermath</title>
<style>*{box-sizing:border-box}body{margin:0;height:100vh;padding-bottom:40px;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;background:${background};color:${text};font:14px/21px Inter,"Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;-webkit-app-region:drag;user-select:none}
.mark{width:44px;height:44px}h1{margin:26px 0 0;font-size:22px;line-height:30px;font-weight:650}p{margin:6px 0 0;max-width:420px;color:${mix(62)}}
nav{display:flex;gap:6px;margin-top:26px}a{-webkit-app-region:no-drag;display:inline-flex;align-items:center;height:36px;padding:0 18px;border-radius:9px;font-size:13.5px;font-weight:600;color:${mix(62)};text-decoration:none}a.main{background:${text};color:${background}}a:focus-visible{outline:2px solid ${mix(50)};outline-offset:2px}
.foot{margin-top:14px;font-size:12px;line-height:18px;white-space:pre-line}
ol{list-style:none;margin:26px 0 0;padding:0;width:360px;border:1px solid ${mix(9)};border-radius:14px;background:${mix(5)};text-align:left}li{display:flex;align-items:center;gap:12px;height:44px;padding:0 16px;font-size:13.5px}li+li{border-top:1px solid ${mix(9)}}li.next{color:${mix(62)}}i{display:flex;width:16px;justify-content:center}
.dot{width:6px;height:6px;border-radius:3px;background:${mix(9)}}.spin{width:14px;height:14px;border-radius:50%;border:1.6px solid ${mix(22)};border-top-color:${text};animation:turn 1s linear infinite}@keyframes turn{to{transform:rotate(360deg)}}@media (prefers-reduced-motion:reduce){.spin{animation:none}}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
pre{margin:18px 0 0;max-width:560px;max-height:140px;overflow:auto;font:12px/18px ui-monospace,Consolas,monospace;color:${mix(62)};white-space:pre-wrap;text-align:left;user-select:text;-webkit-app-region:no-drag}</style></head>
<body>${MARK}<h1>${title}</h1><p>${sub}</p>${body}</body></html>`;
};
