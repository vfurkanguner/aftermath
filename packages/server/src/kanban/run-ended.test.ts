import { expect, test } from "vite-plus/test";
import { onTestRunEnded, testRunEnded } from "./run-ended.js";

/*
 * Review round 3: a card's test run that ended tells its listeners (the device service shuts down
 * the simulators booted for that chat). One listener's failure never stops another.
 */

test("every listener hears an ended test run; one that throws does not stop the others", () => {
  const heard: string[] = [];
  const offBad = onTestRunEnded(() => {
    throw new Error("boom");
  });
  const off = onTestRunEnded((threadId) => heard.push(threadId));
  testRunEnded("thread-1");
  expect(heard).toEqual(["thread-1"]);
  off();
  offBad();
  testRunEnded("thread-2");
  expect(heard).toEqual(["thread-1"]);
});
