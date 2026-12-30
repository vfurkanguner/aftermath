import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vite-plus/test";
import { parseProcNet, readProcPorts } from "./proc-ports.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const HEAD = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
const row = (local: string, state: string, inode: number) => `   0: ${local} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0 100 0 0 10 0\n`;

it("only listening sockets, with their address as lsof writes it", () => {
  const read = parseProcNet(
    HEAD +
      row("0100007F:1435", "0A", 11) +
      row("00000000:0BB8", "0A", 12) +
      row("00000000000000000000000001000000:1436", "0A", 13) +
      row("00000000000000000000000000000000:1437", "0A", 14) +
      row("0100007F:1438", "01", 15),
  );
  expect([...read]).toEqual([
    ["11", { address: "127.0.0.1:5173", port: 5173 }],
    ["12", { address: "*:3000", port: 3000 }],
    ["13", { address: "[::1]:5174", port: 5174 }],
    ["14", { address: "*:5175", port: 5175 }],
  ]);
});

it("the same port in two networks: each with its own process and folder", async () => {
  const root = mkdtempSync(join(tmpdir(), "proc-"));
  roots.push(root);
  const process = (pid: string, net: string, name: string, cwd: string, inode: number | null, table: string) => {
    mkdirSync(join(root, pid, "ns"), { recursive: true });
    mkdirSync(join(root, pid, "net"));
    mkdirSync(join(root, pid, "fd"));
    symlinkSync(`net:[${net}]`, join(root, pid, "ns", "net"));
    symlinkSync(cwd, join(root, pid, "cwd"));
    symlinkSync("/dev/null", join(root, pid, "fd", "0"));
    if (inode !== null) symlinkSync(`socket:[${inode}]`, join(root, pid, "fd", "3"));
    writeFileSync(join(root, pid, "comm"), `${name}\n`);
    writeFileSync(join(root, pid, "net", "tcp"), table);
    writeFileSync(join(root, pid, "net", "tcp6"), HEAD);
  };
  process("self", "1", "node", "/app", null, HEAD);
  process("10", "1", "node", "/app", 21, HEAD + row("0100007F:0FA0", "0A", 21));
  // A sandbox's first process holds nothing itself; its dev server does.
  process("20", "2", "bash", "/work/a", null, HEAD + row("0100007F:1435", "0A", 31));
  process("21", "2", "vite", "/work/a", 31, HEAD + row("0100007F:1435", "0A", 31));
  process("30", "3", "vite", "/work/b", 41, HEAD + row("0100007F:1435", "0A", 41));
  const read = await readProcPorts(root);
  expect(read.own).toBe("net:[1]");
  expect(read.listens.map(({ pid, process: name, net, port }) => [pid, name, net, port]).sort()).toEqual([
    [10, "node", "net:[1]", 4000],
    [21, "vite", "net:[2]", 5173],
    [30, "vite", "net:[3]", 5173],
  ]);
  expect(read.cwds.get(21)).toBe("/work/a");
  expect(read.cwds.get(30)).toBe("/work/b");
});
