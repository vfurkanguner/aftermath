import { describe, expect, test } from "vite-plus/test";
import { RpcClient, RpcError, type Transport } from "./rpc.js";

const pair = () => {
  const sent: string[] = [];
  let line: (l: string) => void = () => {};
  let close: (why: string) => void = () => {};
  const transport: Transport = {
    send: (l) => sent.push(l),
    onLine: (listener) => {
      line = listener;
    },
    onClose: (listener) => {
      close = listener;
    },
    close: () => close("closed"),
  };
  return { transport, sent, push: (l: string) => line(l), die: (why: string) => close(why) };
};

describe("RpcClient", () => {
  test("matches responses by id and surfaces errors", async () => {
    const p = pair();
    const client = new RpcClient(p.transport);
    const a = client.request("a", {});
    const b = client.request("b", {});
    p.push(JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -1, message: "nope" } }));
    p.push(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }));
    await expect(a).resolves.toEqual({ ok: true });
    await expect(b).rejects.toThrow("nope");
  });

  test("ignores lines that are not protocol", async () => {
    const p = pair();
    const client = new RpcClient(p.transport);
    const seen: string[] = [];
    client.onNotification((method) => seen.push(method));
    p.push("WARN something on stdout");
    p.push("[1,2]");
    p.push(JSON.stringify({ jsonrpc: "2.0", method: "x/y", params: {} }));
    expect(seen).toEqual(["x/y"]);
  });

  test("answers server requests, and with an error when the handler throws", async () => {
    const p = pair();
    const client = new RpcClient(p.transport);
    client.onRequest(async (method) => {
      if (method === "ok") return { decision: "accept" };
      throw new RpcError("bad", -5);
    });
    p.push(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ok", params: {} }));
    p.push(JSON.stringify({ jsonrpc: "2.0", id: 8, method: "bad", params: {} }));
    await new Promise((r) => setTimeout(r, 0));
    expect(p.sent.map((l) => JSON.parse(l))).toEqual([
      { jsonrpc: "2.0", id: 7, result: { decision: "accept" } },
      { jsonrpc: "2.0", id: 8, error: { code: -5, message: "bad" } },
    ]);
  });

  test("the other side closing rejects what is pending and every later request", async () => {
    const p = pair();
    const client = new RpcClient(p.transport);
    const pending = client.request("a", {});
    p.die("exited");
    await expect(pending).rejects.toThrow("exited");
    await expect(client.request("b", {})).rejects.toThrow("exited");
    expect(client.closed).toBe(true);
  });
});
