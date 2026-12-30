import { createServer } from "node:net";
import { describe, expect, test } from "vite-plus/test";
import { addressOf, parseProcNet, readProc } from "./proc.js";

describe("Linux's listening ports", () => {
  test("addresses as lsof writes them", () => {
    expect(addressOf("0100007F:0BB8")).toBe("127.0.0.1:3000");
    expect(addressOf("00000000:1F90")).toBe("*:8080");
    expect(addressOf("00000000000000000000000001000000:12BF")).toBe("[::1]:4799");
    expect(addressOf("nonsense")).toBeNull();
  });

  test("only listening sockets, by inode", () => {
    const text = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 4242 1 0
   1: 0100007F:0BB8 0100007F:9999 01 00000000:00000000 00:00000000 00000000  1000        0 4243 1 0`;
    expect([...parseProcNet(text)]).toEqual([["4242", "127.0.0.1:3000"]]);
  });

  test.runIf(process.platform === "linux")("finds this process's own port and folder", async () => {
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as { port: number };
    const found = await readProc();
    server.close();
    expect(found.listens.find((l) => l.port === port)).toMatchObject({ pid: process.pid, address: `127.0.0.1:${port}` });
    expect(found.cwds.get(process.pid)).toBe(process.cwd());
  });
});
