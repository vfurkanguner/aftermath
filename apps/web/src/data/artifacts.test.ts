import { beforeEach, expect, test, vi } from "vite-plus/test";

const calls: string[] = [];
let answer: (rpc: string) => Promise<unknown> = async () => ({ ok: false, error: {} });
vi.mock("./connection", () => ({
  call: (f: (c: unknown) => string) => {
    const rpc = f({ ListArtifacts: () => "list", GetArtifact: () => "get" });
    calls.push(rpc);
    return answer(rpc);
  },
}));
const store = await import("./artifacts");

const detail = (version: number) => ({ artifact: { id: "a", projectId: "p", title: `v${version}`, version }, versions: [] });
beforeEach(() => void (calls.length = 0));

test("a publish that lands during a load is read after it: the held artifact is never the older one", async () => {
  let release = (): void => undefined;
  let n = 0;
  answer = () => {
    const mine = ++n;
    return mine === 1 ? new Promise((r) => (release = () => r({ ok: true, value: detail(1) }))) : Promise.resolve({ ok: true, value: detail(2) });
  };
  const first = store.loadArtifact("a");
  await vi.waitFor(() => expect(calls).toEqual(["get"]));
  const second = store.artifactPublished("a");
  release();
  await Promise.all([first, second]);
  expect(calls).toEqual(["get", "get"]);
  expect(store.artifactTitle("a")).toBe("v2");
});

test("a failed read keeps what is held, and the next one tries again", async () => {
  answer = async () => ({ ok: false, error: { reason: "db" } });
  await store.loadArtifact("a");
  expect(store.artifactTitle("a")).toBe("v2");
  answer = async () => ({ ok: true, value: detail(3) });
  await store.loadArtifact("a");
  expect(store.artifactTitle("a")).toBe("v3");
});
