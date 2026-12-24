import { expect, test } from "vite-plus/test";
import { microphoneName } from "./microphone-name";

test("a microphone is named the way people say it", () => {
  expect(microphoneName("MacBook Pro Microphone (Built-in)")).toBe("MacBook Pro");
  expect(microphoneName("Default - AirPods Pro (Bluetooth)")).toBe("AirPods Pro");
  expect(microphoneName("Shure MV7")).toBe("Shure MV7");
  // Nothing left to say: the name as it is.
  expect(microphoneName("Microphone")).toBe("Microphone");
});
