import { describe, expect, test } from "vite-plus/test";
import { COMMAND_PHRASES, type CommandId, editDistance, matchCommand, normalize } from "./commands";

const id = (utterance: string): CommandId | null => matchCommand(utterance)?.id ?? null;

describe("normalize", () => {
  test("folds case, Turkish letters, apostrophes and punctuation", () => {
    expect(normalize("Board'u AÇ!")).toBe("boardu ac");
    expect(normalize("İzin Ver.")).toBe("izin ver");
    expect(normalize("  Yeni   sohbet ")).toBe("yeni sohbet");
    expect(normalize("Gönder, lütfen")).toBe("gonder lutfen");
  });
});

describe("editDistance", () => {
  test("counts single edits", () => {
    expect(editDistance("send", "send")).toBe(0);
    expect(editDistance("sen", "send")).toBe(1);
    expect(editDistance("new chat", "new cat")).toBe(1);
    expect(editDistance("", "abc")).toBe(3);
  });
});

describe("matchCommand", () => {
  test("every listed phrase matches its own command", () => {
    for (const [command, phrases] of Object.entries(COMMAND_PHRASES)) {
      for (const phrase of phrases) expect(id(phrase), phrase).toBe(command);
    }
  });

  test("English and Turkish, any case, with punctuation the recogniser adds", () => {
    expect(id("Send.")).toBe("send");
    expect(id("Gönder")).toBe("send");
    expect(id("gonder")).toBe("send");
    expect(id("New chat")).toBe("new-chat");
    expect(id("Yeni sohbet.")).toBe("new-chat");
    expect(id("Onayla!")).toBe("approve");
    expect(id("Reddet")).toBe("deny");
    expect(id("Panoyu aç")).toBe("open-board");
  });

  test("fillers around a command carry nothing", () => {
    expect(id("Please send")).toBe("send");
    expect(id("Hey Aftermath, stop")).toBe("stop");
    expect(id("Lütfen gönder")).toBe("send");
    expect(id("send it now please")).toBe("send");
  });

  test("forgives a slip in a longer phrase, never in a short one", () => {
    expect(id("open the bored")).toBe("open-board");
    expect(id("new cat")).toBe("new-chat");
    // Four letters or fewer: exact only ("sen" is a word of its own, "dut" not "dur").
    expect(id("sen")).toBeNull();
    expect(id("dut")).toBeNull();
  });

  test("sentences and unknown words are no command (dictation instead)", () => {
    expect(id("send the build logs to the channel when it is done")).toBeNull();
    expect(id("refactor the parser")).toBeNull();
    expect(id("")).toBeNull();
    expect(id("please")).toBeNull();
    expect(id("bunu düzelt")).toBeNull();
  });
});
