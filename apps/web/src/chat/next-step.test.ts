import type { EndedJob } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import type { PartView } from "@/data/thread-view";
import { asksOwner, shortReply, threadEnd } from "./next-step";

const job = (patch: Partial<EndedJob> = {}): EndedJob => ({ id: "j1", kind: "board", command: "pnpm test", title: "Checkout test", state: "failed", ranMs: 268_000, ...patch });
const turn = (patch: Record<string, unknown> = {}) => ({ state: "completed" as const, parts: [] as PartView[], userText: "Test it", userAttachments: [], ...patch });
const ended = (j: EndedJob): PartView => ({ kind: "notice", seq: 1, text: "", job: j });
const says = (text: string): PartView => ({ kind: "text", partId: "p", text });
const step = { kind: "tool" } as unknown as PartView;

describe("whether a reply asks the owner something", () => {
  test("its last paragraph does", () => {
    expect(asksOwner("Done.\n\nCommit'leyip `main`'e alayım ve kopyaları sileyim mi?")).toBe(true);
    expect(asksOwner("Done.\n\n**Shall I merge it?** Nothing else is waiting.")).toBe(true);
    expect(asksOwner("Merge or keep?\n```sh\ngit merge x\n```")).toBe(true);
  });

  test("with its choices listed under it", () => {
    expect(asksOwner("Hangisini yapayım?\n\n1. Merge et\n2. Bekle")).toBe(true);
    expect(asksOwner("Which one?\n\n- Merge\n\n- Wait")).toBe(true);
    expect(asksOwner("It is done:\n\n- Merged\n- Pushed")).toBe(false);
  });

  test("not an earlier question, an address or code", () => {
    expect(asksOwner("Why did it fail? The port was taken.\n\nIt is fixed now.")).toBe(false);
    expect(asksOwner("See http://localhost:3000/?id=3 for it.")).toBe(false);
    expect(asksOwner("It now reads `ready ? a : b`.")).toBe(false);
    expect(asksOwner("Here it is:\n\n```ts\nconst a = b ? c : d;\n```")).toBe(false);
    expect(asksOwner("")).toBe(false);
  });
});

test("a long reply is cut at a word", () => {
  const reply = "evet, commit edip main'e al, sonra uygulamayı kur";
  expect(shortReply(reply)).toBe(reply);
  expect(shortReply(`${reply} ve kopyaları sil`)).toBe("evet, commit edip main'e al, sonra uygulamayı kur ve…");
});

describe("what a thread's end is about", () => {
  const failed = turn({ parts: [ended(job())] });

  test("a failed job, on the agent's own report, not after the owner wrote again", () => {
    expect(threadEnd([failed])).toMatchObject({ about: "job", job: { id: "j1" }, lookedInto: false });
    expect(threadEnd([failed, turn({ userText: "", parts: [says("The test failed.")] })])).toMatchObject({ about: "job", lookedInto: false });
    expect(threadEnd([failed, turn({ userText: "", state: "running" })])).toBeNull();
    expect(threadEnd([failed, turn()])).toBeNull();
  });

  test("the agent's question goes before the job that failed", () => {
    expect(threadEnd([failed, turn({ userText: "", parts: [says("All fixed. Shall I merge it?")] })])).toEqual({ about: "question" });
    expect(threadEnd([turn({ parts: [says("Shall I merge it?")] })])).toEqual({ about: "question" });
    // Stopped half way: what it said last isn't a question it waits on.
    expect(threadEnd([turn({ state: "interrupted", parts: [says("Shall I")] })])).toBeNull();
  });

  test("a job the agent already looked into", () => {
    expect(threadEnd([failed, turn({ userText: "", parts: [step, says("The port was taken.")] })])).toMatchObject({ about: "job", lookedInto: true });
    expect(threadEnd([turn({ parts: [step, ended(job()), says("It failed.")] })])).toMatchObject({ lookedInto: false });
  });

  test("never one that went well or that the owner stopped", () => {
    expect(threadEnd([turn({ parts: [ended(job({ state: "done" }))] })])).toBeNull();
    expect(threadEnd([turn({ parts: [ended(job({ state: "stopped" }))] })])).toBeNull();
    // The last job decides.
    expect(threadEnd([turn({ parts: [ended(job()), ended(job({ id: "j2", state: "done" }))] })])).toBeNull();
  });
});
