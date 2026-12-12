#!/usr/bin/env node
// E2E stand-in for "Aftermath Computer Use.app" (AFTERMATH_TEST_COMPUTER_HELPER): a fake Mac with
// two running apps, so the computer-use path runs end to end without touching real apps or asking
// macOS anything. Each op it is asked for is appended to AFTERMATH_TEST_COMPUTER_LOG when set.
//  - dev.aftermath.fake.notes (full tier): window 101 "Notes fixture"; its top-left 100×100 is a
//    link (a click there is refused as the real helper does).
//  - com.apple.Safari (read tier): window 201.
//  - window 999 of any app never answers (Stop must kill it).
// One JSON request on stdin, one JSON line on stdout, as the real helper.

import { appendFileSync } from "node:fs";
import { Socket } from "node:net";

// A 1×1 PNG.
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const APPS = {
  "dev.aftermath.fake.notes": { name: "Fake Notes", windows: [{ id: 101, title: "Notes fixture", width: 800, height: 600 }] },
  "com.apple.Safari": { name: "Safari", windows: [{ id: 201, title: "Fixture page", width: 1200, height: 800 }] },
};

const answer = (o) => {
  process.stdout.write(`${JSON.stringify(o)}\n`);
  process.exit(0);
};

// The real app's handshake (helper.ts): the request comes only over fd 3, the server's socket.
const PREFIX = "AFTERMATH-COMPUTER-USE/1";
let channel;
try {
  channel = new Socket({ fd: 3, readable: true, writable: true });
} catch {
  answer({ ok: false, error: "caller", detail: "no handshake socket" });
}
channel.on("error", () => answer({ ok: false, error: "caller", detail: "no handshake socket" }));
const head = `${PREFIX} REQUEST ${process.pid} `;
let input = "";
channel.setEncoding("utf8");
channel.on("data", (c) => {
  input += c;
  const at = input.indexOf("\n");
  if (at < 0) return;
  const line = input.slice(0, at);
  clearTimeout(noRequest);
  if (!line.startsWith(head)) answer({ ok: false, error: "caller", detail: "the server did not hand over a request" });
  handle(line.slice(head.length));
});
channel.write(`${PREFIX} HELLO ${process.pid}\n`);
const noRequest = setTimeout(() => answer({ ok: false, error: "caller", detail: "no request from the server" }), 5_000);

const handle = (json) => {
  let req;
  try {
    req = JSON.parse(json);
  } catch {
    answer({ ok: false, error: "bad-request" });
  }
  if (process.env.AFTERMATH_TEST_COMPUTER_LOG) appendFileSync(process.env.AFTERMATH_TEST_COMPUTER_LOG, `${req.op}\n`);
  // The helper identity's own permissions (the owner granted "Aftermath Computer Use", in this fake).
  if (req.op === "permissions" || req.op === "request-permissions") answer({ ok: true, screenRecording: true, accessibility: true });
  if (req.op === "apps") answer({ ok: true, apps: Object.entries(APPS).map(([bundleId, a]) => ({ bundleId, name: a.name, active: false })) });
  const app = APPS[req.bundleId];
  if (app === undefined) answer({ ok: false, error: "not-running" });
  if (req.windowId === 999) {
    setInterval(() => undefined, 1000);
    return;
  }
  const win = req.windowId === undefined ? app.windows[0] : app.windows.find((w) => w.id === req.windowId);
  if (win === undefined) answer({ ok: false, error: "no-window" });
  switch (req.op) {
    case "windows":
      answer({ ok: true, windows: app.windows });
    case "screenshot":
      answer({ ok: true, png: PNG, windowId: win.id, width: win.width, height: win.height, windows: app.windows });
    case "click":
      if (req.x < 100 && req.y < 100) answer({ ok: false, error: "link" });
      answer({ ok: true });
    case "scroll":
    case "type":
    case "key":
    case "menu":
      answer({ ok: true });
    default:
      answer({ ok: false, error: "bad-request" });
  }
};
