// Stand-in for `aftermath-device-helper --speech` (Speech.swift), for E2E: speaks the same
// newline-delimited JSON, recognises nothing. The desktop runs it under Electron as Node when
// AFTERMATH_TEST_SPEECH_HELPER points here.
//
// - ready: available, locales en-US, tr-TR and is-IS (en-US installed).
// - start: preparing, then listening. Locale "xx-XX" fails with unsupported-locale instead, and
//   "is-IS" with locale-unavailable (this Mac isn't offered its model).
// - audio: the first chunk shows "hello" as volatile text; from the fifth on, "hello from" is
//   settled and "the stand-in" volatile.
// - stop: done with "hello from the stand-in", or AFTERMATH_TEST_SPEECH_SAY's text (only if audio
//   came), else "". With AFTERMATH_TEST_SPEECH_EMPTY_FINAL=1: a blank text event, then done with ""
//   (the legacy recogniser's empty final after a long silence).
// - cancel: done, cancelled.
// AFTERMATH_TEST_SPEECH_LOG (optional): every command is appended there as one JSON line, audio as
// its byte count only, so a test can check what reached the recogniser.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = process.env.AFTERMATH_TEST_SPEECH_LOG;
/** AFTERMATH_TEST_SPEECH_SAY (optional): a file whose text, when present, is what was "said". */
const sayFile = process.env.AFTERMATH_TEST_SPEECH_SAY;
const said = () => {
  if (sayFile && existsSync(sayFile)) {
    const text = readFileSync(sayFile, "utf8").trim();
    if (text !== "") return text;
  }
  return "hello from the stand-in";
};
/** AFTERMATH_TEST_SPEECH_EMPTY_FINAL=1: a stop ends with a blank text, then done with "". */
const emptyFinal = process.env.AFTERMATH_TEST_SPEECH_EMPTY_FINAL === "1";
/** AFTERMATH_TEST_SPEECH_ERROR (optional): every start fails with this reason (a refused permission). */
const failWith = process.env.AFTERMATH_TEST_SPEECH_ERROR;
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const note = (o) => {
  if (log) appendFileSync(log, `${JSON.stringify(o)}\n`);
};

let session = null;

out({ type: "ready", available: true, locales: ["en-US", "tr-TR", "is-IS"], installed: ["en-US"] });

/** Locales whose `start` fails at once, and the reason. */
const FAILING = { "xx-XX": "unsupported-locale", "is-IS": "locale-unavailable" };

createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === "audio") {
    const bytes = Buffer.from(msg.pcm ?? "", "base64").length;
    note({ type: "audio", id: msg.id, bytes });
    if (session === null || session.id !== msg.id || session.done) return;
    session.chunks += 1;
    if (session.chunks === 1) out({ type: "text", id: msg.id, final: "", volatile: "hello" });
    if (session.chunks === 5) out({ type: "text", id: msg.id, final: "hello from", volatile: "the stand-in" });
    return;
  }
  note(msg);
  switch (msg.type) {
    case "start":
      if (session !== null && !session.done) out({ type: "done", id: session.id, text: "", cancelled: true });
      session = { id: msg.id, chunks: 0, done: false };
      out({ type: "state", id: msg.id, state: "preparing" });
      if (failWith || Object.hasOwn(FAILING, msg.locale)) {
        out({ type: "error", id: msg.id, reason: failWith || FAILING[msg.locale], detail: msg.locale });
        out({ type: "done", id: msg.id, text: "", cancelled: false });
        session.done = true;
        return;
      }
      out({ type: "state", id: msg.id, state: "listening" });
      break;
    case "stop":
      if (session?.id !== msg.id || session.done) return;
      session.done = true;
      if (emptyFinal) {
        // The legacy recogniser after a long silence: the end of audio brings an empty final.
        out({ type: "text", id: msg.id, final: "", volatile: "" });
        out({ type: "done", id: msg.id, text: "", cancelled: false });
        return;
      }
      out({ type: "done", id: msg.id, text: session.chunks > 0 ? said() : "", cancelled: false });
      break;
    case "cancel":
      if (session?.id !== msg.id || session.done) return;
      session.done = true;
      out({ type: "done", id: msg.id, text: "", cancelled: true });
      break;
  }
});
process.stdin.on("end", () => process.exit(0));
