import { spawn } from "node:child_process";
import { expect, test } from "vite-plus/test";
import { bootTicksOf, elapsedMs, makeFindJobPort, portsNamed, runsTests } from "./job-port.js";

test("the ports a command or its output names", () => {
  expect(portsNamed("cd /w && python3 -m http.server 8765 --bind 127.0.0.1")).toEqual([8765]);
  expect(portsNamed("npx vite --port 5173")).toEqual([5173]);
  expect(portsNamed("npx serve -l 3000 dist")).toEqual([3000]);
  expect(portsNamed("PORT=4000 npm start")).toEqual([4000]);
  expect(portsNamed("  ➜  Local:   http://localhost:5174/\n  ➜  Network: use --host")).toEqual([5174]);
  expect(portsNamed("Server listening on port 8080")).toEqual([8080]);
  expect(portsNamed("npm test -- 12:30:45 report 2026")).toEqual([]);
  expect(portsNamed("http://localhost:99999")).toEqual([]);
});

test("a run of tests is no server, a folder's name is no run", () => {
  for (const c of ["npx playwright test", "npm run test:e2e", "pnpm test", "cd /w && vitest run", "pytest -q"]) expect(runsTests(c), c).toBe(true);
  for (const c of ["npm run dev", "cd /w/latest && python3 -m http.server 8765", "node contest.js", "cd /w/my-tests-app && vite", "cd /w/test && python3 -m http.server 8765", "npx serve ./tests -l 3000"]) expect(runsTests(c), c).toBe(false);
});

test("only a port that a process begun after the job listens on", async () => {
  const listens = async () => [{ pid: 1, process: "node", address: "127.0.0.1:3000", port: 3000 }, { pid: 2, process: "node", address: "*:5173", port: 5173 }];
  const find = makeFindJobPort({ listens, beganAt: async (pid) => (pid === 1 ? 1_000 : 60_500) });
  expect(await find([3000], 60_000)).toBeNull();
  expect(await find([3000, 5173], 60_000)).toEqual({ port: 5173, beganAt: 60_500 });
  expect(await find([8080], 0)).toBeNull();
  expect(await find([], 0)).toBeNull();
});

test("how long a process ran, as ps and /proc say it", () => {
  expect(elapsedMs("   00:05\n")).toBe(5_000);
  expect(elapsedMs("01:02:03")).toBe(3_723_000);
  expect(elapsedMs("2-00:00:01")).toBe(172_801_000);
  expect(elapsedMs("")).toBeNull();
  expect(bootTicksOf(`42 (my (odd) name) S ${Array.from({ length: 18 }, () => "0").join(" ")} 777 0`)).toBe(777);
  expect(bootTicksOf("")).toBeNull();
});

test("finds a real server", async () => {
  const startedAt = Date.now();
  const child = spawn(process.execPath, ["-e", 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>console.log(s.address().port))']);
  try {
    const port = await new Promise<number>((resolve) => child.stdout.once("data", (d) => resolve(Number(String(d)))));
    const find = makeFindJobPort();
    expect(await find([port], startedAt)).toMatchObject({ port });
    expect(await find([port], startedAt + 3_600_000)).toBeNull();
  } finally {
    child.kill();
  }
});
