import { describe, expect, test } from "vite-plus/test";
import { IK_MESSAGE1_BYTES } from "./noise.js";
import { isNoiseFirstByte, MESSAGE1_PAYLOAD_MAX } from "./noise-duplex.js";

/*
 * Cloud 2 regression: the responder told Noise from plaintext by a first byte of exactly 0, which is
 * message 1's length high byte only while message 1 is under 256 bytes. An account admission (a
 * phone's or a Mac's ID token in message 1's payload) is longer, so it was handed on as plaintext and
 * dropped. Every message 1 length must classify as Noise, every HTTP method as plaintext.
 */
describe("isNoiseFirstByte", () => {
  test("every possible message 1 length's high byte is Noise", () => {
    for (let len = IK_MESSAGE1_BYTES; len <= IK_MESSAGE1_BYTES + MESSAGE1_PAYLOAD_MAX; len += 1) expect(isNoiseFirstByte(len >>> 8)).toBe(true);
  });
  test("HTTP methods are not", () => {
    for (const method of ["GET", "POST", "PUT", "DELETE", "HEAD", "OPTIONS", "PATCH", "CONNECT", "TRACE"]) expect(isNoiseFirstByte(method.charCodeAt(0))).toBe(false);
  });
});
