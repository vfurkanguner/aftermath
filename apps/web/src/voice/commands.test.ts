import { describe, expect, test } from "vite-plus/test";
import { COMMAND_PHRASES, type CommandId, editDistance, matchCommand, normalize, splitTrailingSend } from "./commands";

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

describe("splitTrailingSend", () => {
  test("strips an English send phrase at the end, with its punctuation", () => {
    expect(splitTrailingSend("Fix the parser, send.")).toEqual({ body: "Fix the parser", phrase: "send." });
    expect(splitTrailingSend("Fix the parser. Send it")).toEqual({ body: "Fix the parser.", phrase: "Send it" });
    expect(splitTrailingSend("rename the file send now")?.body).toBe("rename the file");
    expect(splitTrailingSend("rename the file — send message!")?.body).toBe("rename the file");
    expect(splitTrailingSend("add tests, send it please.")?.body).toBe("add tests");
  });

  test("strips a Turkish send phrase at the end, longest first", () => {
    expect(splitTrailingSend("Devam et gönder")).toEqual({ body: "Devam et", phrase: "gönder" });
    expect(splitTrailingSend("Testleri yaz, şimdi gönder.")).toEqual({ body: "Testleri yaz", phrase: "şimdi gönder." });
    expect(splitTrailingSend("Devam et. Mesajı gönder")?.body).toBe("Devam et.");
    expect(splitTrailingSend("devam et gönder bunu")?.body).toBe("devam et");
    expect(splitTrailingSend("devam et yolla lütfen")?.body).toBe("devam et");
    // The recogniser's spelling either way.
    expect(splitTrailingSend("devam et GONDER")?.body).toBe("devam et");
  });

  test("a phrase in the middle is text", () => {
    expect(splitTrailingSend("I'll send it tomorrow")).toBeNull();
    expect(splitTrailingSend("gönder butonunu düzelt")).toBeNull();
    expect(splitTrailingSend("the sender")).toBeNull();
  });

  test("no near-misses: only the phrase itself counts", () => {
    expect(splitTrailingSend("Önder")).toBeNull();
    expect(splitTrailingSend("dosyayı gönderdim")).toBeNull();
    expect(splitTrailingSend("we spend")).toBeNull();
  });

  test("the phrase alone leaves an empty body", () => {
    expect(splitTrailingSend("Gönder.")).toEqual({ body: "", phrase: "Gönder." });
    expect(splitTrailingSend("send now")?.body).toBe("");
    expect(splitTrailingSend("okay send")?.body).toBe("okay");
    expect(splitTrailingSend("")).toBeNull();
  });

  test("the new phrases are commands too", () => {
    expect(id("send now")).toBe("send");
    expect(id("şimdi gönder")).toBe("send");
  });
});
