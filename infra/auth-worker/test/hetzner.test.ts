import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vite-plus/test";
import { cloudInit, hetznerProvider } from "../src/cloud/hetzner.js";
import { cloudflareNames, type HostNames } from "../src/cloud/dns.js";
import { ProviderError, SIZES, type HostRef } from "../src/cloud/provider.js";
import { hostAddresses, providerFromEnv } from "../src/cloud/setup.js";
import type { Env } from "../src/env.js";
import { fakeHetzner, TOKEN } from "./fake-hetzner.js";

const IMAGE = "registry.example.test/aftermath-host:2026.12.1";
const CONTROL = "control-token-abcdefghijklmnopqrstuvwxyz0123";
const ENV = { AFTERMATH_MACHINE_KIND: "cloud", AFTERMATH_HOST_ID: "c-Host_0001", AFTERMATH_AUTH_URL: "https://auth.example.test" };

const setup = (o: { hostDomain?: string; names?: HostNames; serverTypes?: { standard?: string; large?: string } } = {}) => {
  const api = fakeHetzner();
  let clock = 0;
  const provider = hetznerProvider({ token: TOKEN, fetch: api.fetch, sleep: async (ms) => void (clock += ms), now: () => clock, ...o });
  const spec = { hostId: "c-Host_0001", region: "fsn1", size: SIZES.standard, image: IMAGE, env: ENV, secret: { AFTERMATH_CONTROL_TOKEN: CONTROL } };
  const ref = (machineId: string | null, volumeId: string): HostRef => ({ hostId: spec.hostId, region: "fsn1", size: SIZES.standard, machineId, volumeId, env: ENV });
  return { api, provider, spec, ref };
};

describe("Hetzner Cloud: a host is a volume, an address and (while awake) a server", () => {
  it("creates a volume, a kept primary IPv4 and a server on them; the control token only goes to the first boot", async () => {
    const t = setup();
    const made = await t.provider.create(t.spec);
    const volume = [...t.api.volumes.values()][0]!;
    const ip = [...t.api.ips.values()][0]!;
    const server = [...t.api.servers.values()][0]!;
    expect(volume).toMatchObject({ size: 40, location: "fsn1", labels: { "aftermath-host": "c-Host_0001" }, server: server.id });
    expect(ip).toMatchObject({ auto_delete: false, location: "fsn1", assignee_id: server.id });
    expect(server).toMatchObject({ server_type: "cx33", location: "fsn1", volumes: [volume.id], name: "am-c-host-0001" });
    expect(made).toEqual({ machineId: String(server.id), volumeId: String(volume.id), publicHost: ip.ip });
    expect(server.user_data).toContain(`scsi-0HC_Volume_${volume.id}`);
    expect(server.user_data).toContain(`printf %s '${CONTROL}' > $SECRETS/control-token`);
    // Never in the container's environment.
    expect(server.user_data).not.toMatch(new RegExp(`-e [A-Z_]+='${CONTROL}'`));
    // The token is sent to Hetzner only as the bearer: never in a body.
    expect(JSON.stringify(t.api.requests)).not.toContain(TOKEN);
  });

  it("a lost disk is an error, or with `restore` a new disk the server fills from the backup before Aftermath starts", async () => {
    const t = setup();
    const made = await t.provider.create(t.spec);
    await t.provider.stop(t.ref(made.machineId, made.volumeId));
    const old = [...t.api.volumes.keys()][0]!;
    t.api.volumes.delete(old);
    await expect(t.provider.start(t.ref(null, made.volumeId), IMAGE)).rejects.toThrow("disk is gone");
    expect(t.api.volumes.size).toBe(0);
    const back = await t.provider.start(t.ref(null, made.volumeId), IMAGE, { secret: { AFTERMATH_CONTROL_TOKEN: "new-token" } });
    expect(back).toMatchObject({ publicHost: made.publicHost, volumeId: String([...t.api.volumes.keys()][0]) });
    const script = [...t.api.servers.values()][0]!.user_data;
    const at = (text: string) => script.indexOf(text);
    expect(at("aftermath-backup restore\n")).toBeGreaterThan(at("chmod 700 /usr/local/sbin/aftermath-backup"));
    expect(at("docker run -d --name aftermath ")).toBeGreaterThan(at("aftermath-backup restore\n"));
    // Once for the backup keys, and once more over the old token the backup brought back.
    expect(script.match(/^\( umask 077; printf %s 'new-token' > \$SECRETS\/control-token;/gm)).toHaveLength(2);
  });

  it("every server backs its disk up by itself; the script it installs is valid", async () => {
    const t = setup();
    await t.provider.create(t.spec);
    const script = [...t.api.servers.values()][0]!.user_data;
    expect(script).not.toContain("aftermath-backup restore\n");
    expect(script).toContain("systemctl enable --now aftermath-backup.timer");
    const inner = /<<'BACKUP'\n([\s\S]*?)\nBACKUP\n/.exec(script)![1]!;
    expect(spawnSync("bash", ["-n"], { input: inner }).status).toBe(0);
    expect(Buffer.byteLength(script)).toBeLessThan(32 * 1024);
  });

  it("names the host <ip with dashes>.<domain> when a domain is set, and Caddy gets a public certificate for it", async () => {
    const t = setup({ hostDomain: "sslip.io" });
    const made = await t.provider.create(t.spec);
    expect(made.publicHost).toMatch(/^203-0-113-\d+\.sslip\.io$/);
    const server = [...t.api.servers.values()][0]!;
    expect(server.user_data).toContain(`\n${made.publicHost} {\n  reverse_proxy aftermath:8443\n}\n`);
    // A bare IP: Caddy's internal certificate.
    const bare = setup();
    await bare.provider.create(bare.spec);
    expect([...bare.api.servers.values()][0]!.user_data).toContain("  tls internal\n");
  });

  it("our own name comes first and sslip.io stays; without the record the host is made all the same; the record goes before the address", async () => {
    const records = new Map<string, string>();
    let down = false;
    const guard = () => (down ? Promise.reject(new Error("down")) : Promise.resolve());
    const names: HostNames = {
      domain: "hosts.example.test",
      ensure: (name, ip) => guard().then(() => void records.set(name, ip)),
      remove: (name) => guard().then(() => void records.delete(name)),
    };
    const t = setup({ hostDomain: "sslip.io", names });
    const made = await t.provider.create(t.spec);
    const ip = [...t.api.ips.values()][0]!.ip;
    const dashed = ip.replaceAll(".", "-");
    const [own, backup] = [`${dashed}.hosts.example.test`, `${dashed}.sslip.io`];
    expect(made.publicHost).toBe(own);
    expect(records).toEqual(new Map([[own, ip]]));
    expect([...t.api.servers.values()][0]!.user_data).toContain(`\n${own}, ${backup} {\n`);
    expect(hostAddresses({ CLOUD_OWN_DOMAIN: "hosts.example.test" } as Env, own)).toEqual([own, backup]);
    expect(hostAddresses({ CLOUD_OWN_DOMAIN: "hosts.example.test" } as Env, backup)).toEqual([backup]);
    expect(hostAddresses({} as Env, backup)).toEqual([backup]);

    down = true;
    const ref = t.ref(made.machineId, made.volumeId);
    await t.provider.stop(ref);
    expect((await t.provider.start(ref, IMAGE)).publicHost).toBe(backup);
    expect([...t.api.servers.values()][0]!.user_data).toContain(`\n${backup}, ${own} {\n`);
    // The name still leads to the address: it is kept until the record can go.
    await expect(t.provider.destroy(ref)).rejects.toThrow("could not be removed");
    expect(t.api.ips.size).toBe(1);
    down = false;
    await t.provider.destroy(ref);
    expect([records.size, t.api.ips.size]).toEqual([0, 0]);

    // Removed while it was being made: its address is gone when the server is asked for.
    const late = setup({
      hostDomain: "sslip.io",
      names: { ...names, ensure: (name, at) => names.ensure(name, at).then(() => (late.api.ips.clear(), late.api.volumes.clear())) },
    });
    await expect(late.provider.create(late.spec)).rejects.toThrow();
    expect(records.size).toBe(0);
  });

  it("writes A records at Cloudflare: made once, corrected, removed; a refusal is an error", async () => {
    const records = new Map<string, { name: string; content: string }>();
    const calls: string[] = [];
    const ok = (result: unknown) => Response.json({ success: true, result });
    const names = cloudflareNames({
      domain: "hosts.example.test",
      zoneId: "zone",
      token: "good",
      fetch: (async (input: string, init: RequestInit) => {
        const url = new URL(input);
        calls.push(init.method!);
        expect(url.pathname).toMatch(/^\/client\/v4\/zones\/zone\/dns_records/);
        if ((init.headers as Record<string, string>).authorization !== "Bearer good") return Response.json({ success: false, errors: [{ code: 10000 }] }, { status: 403 });
        const id = url.pathname.split("/")[6];
        if (init.method === "GET") return ok([...records].filter(([, r]) => r.name === url.searchParams.get("name")).map(([key, r]) => ({ id: key, ...r })));
        if (init.method === "DELETE") return records.delete(id!) ? ok({ id }) : Response.json({ success: false }, { status: 404 });
        const body = JSON.parse(String(init.body)) as { name: string; content: string; proxied: boolean };
        expect(body.proxied).toBe(false);
        records.set(id ?? "r1", { name: body.name, content: body.content });
        return ok({ id: id ?? "r1" });
      }) as unknown as typeof fetch,
    });
    await names.ensure("a.hosts.example.test", "192.0.2.1");
    await names.ensure("a.hosts.example.test", "192.0.2.1");
    expect(calls).toEqual(["GET", "POST", "GET"]);
    await names.ensure("a.hosts.example.test", "192.0.2.2");
    expect([...records.values()]).toEqual([{ name: "a.hosts.example.test", content: "192.0.2.2" }]);
    await names.remove("a.hosts.example.test");
    await names.remove("a.hosts.example.test");
    expect(records.size).toBe(0);
    const refused = cloudflareNames({ domain: "d", zoneId: "zone", token: "bad", fetch: (async () => Response.json({ success: false, errors: [{ code: 10000 }] }, { status: 403 })) as unknown as typeof fetch });
    await expect(refused.ensure("a", "192.0.2.1")).rejects.toThrow("HTTP 403 (10000)");
  });

  it("tries the cheapest type first, then the next when one is sold out, retired or never sold there; none left: a clear error and nothing left behind", async () => {
    const t = setup();
    t.api.retired.add("cx33");
    t.api.unavailable.add("cx43@fsn1");
    await t.provider.create(t.spec);
    expect([...t.api.servers.values()][0]!.server_type).toBe("cpx32");

    const u = setup();
    for (const type of ["cx33", "cx43", "cpx32", "cpx42"]) u.api.unavailable.add(`${type}@fsn1`);
    const failed = await u.provider.create(u.spec).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(ProviderError);
    expect((failed as Error).message).toBe("No server of the sizes cx33, cx43, cpx32, cpx42 is available in fsn1 right now (resource_unavailable). Try again later.");
    expect([u.api.servers.size, u.api.volumes.size, u.api.ips.size]).toEqual([0, 0, 0]);
  });

  it("a large host gets a large type, never a smaller one, when made and when woken; each size's types come from its own var", async () => {
    const t = setup();
    const made = await t.provider.create({ ...t.spec, size: SIZES.large });
    expect([...t.api.servers.values()][0]!.server_type).toBe("cx43");
    const ref = { ...t.ref(made.machineId, made.volumeId), size: SIZES.large };
    await t.provider.stop(ref);
    t.api.unavailable.add("cx43@fsn1").add("cpx42@fsn1");
    await expect(t.provider.start({ ...ref, machineId: null }, IMAGE)).rejects.toThrow("No server of the sizes cx43, cpx42");

    const own = setup({ serverTypes: { large: "ccx33" } });
    await own.provider.create({ ...own.spec, size: SIZES.large });
    expect([...own.api.servers.values()][0]!.server_type).toBe("ccx33");
  });

  it("every server is behind the deployment's one firewall: only 80, 443 and ping come in", async () => {
    const t = setup();
    await t.provider.create(t.spec);
    await t.provider.create({ ...t.spec, hostId: "c-0123456789abcdef" });
    expect(t.api.firewalls.size).toBe(1);
    const firewall = [...t.api.firewalls.values()][0]!;
    expect(firewall.rules.map((r) => r.port)).toEqual(["80", "443", undefined]);
    expect([...t.api.servers.values()].map((s) => s.firewalls)).toEqual([[firewall.id], [firewall.id]]);
  });

  it("transient errors (locked, rate limit, 5xx) are retried; a create retried after a lost answer makes nothing twice", async () => {
    const t = setup();
    t.api.failNext.push({ method: "POST", path: "/volumes", status: 423, code: "locked" }, { method: "POST", path: "/servers", status: 429, code: "rate_limit_exceeded" });
    const first = await t.provider.create(t.spec);
    const again = await t.provider.create(t.spec);
    expect(again).toEqual(first);
    expect([t.api.servers.size, t.api.volumes.size, t.api.ips.size]).toEqual([1, 1, 1]);
  });

  it("a creation that fails half-way removes what it made", async () => {
    const t = setup();
    t.api.failNext.push({ method: "POST", path: "/servers", status: 422, code: "invalid_input" });
    await expect(t.provider.create(t.spec)).rejects.toBeInstanceOf(ProviderError);
    expect([t.api.servers.size, t.api.volumes.size, t.api.ips.size]).toEqual([0, 0, 0]);
  });

  it("sleep shuts the server down and deletes it; the volume and the address stay (only they are billed)", async () => {
    const t = setup();
    const made = await t.provider.create(t.spec);
    expect(await t.provider.stop(t.ref(made.machineId, made.volumeId))).toEqual({ machineId: null });
    expect(t.api.servers.size).toBe(0);
    expect([...t.api.volumes.values()][0]!.server).toBeNull();
    expect([...t.api.ips.values()][0]!.assignee_id).toBeNull();
    expect(t.api.requests.map((r) => `${r.method} ${r.path}`)).toContain(`POST /servers/${made.machineId}/actions/shutdown`);
    // Asleep twice is fine.
    expect(await t.provider.stop(t.ref(null, made.volumeId))).toEqual({ machineId: null });
  });

  it("wake makes a new server on the same volume and address, without the control token; a failed wake leaves no server", async () => {
    const t = setup();
    const made = await t.provider.create(t.spec);
    await t.provider.stop(t.ref(made.machineId, made.volumeId));
    const woken = await t.provider.start(t.ref(null, made.volumeId), `${IMAGE}-next`);
    const server = [...t.api.servers.values()][0]!;
    expect(woken).toEqual({ machineId: String(server.id), publicHost: made.publicHost });
    expect(woken.machineId).not.toBe(made.machineId);
    expect(server.volumes).toEqual([Number(made.volumeId)]);
    expect(server.user_data).toContain(`docker pull '${IMAGE}-next'`);
    expect(server.user_data).not.toContain(CONTROL);
    // Woken already (a retried wake): the same server.
    expect(await t.provider.start(t.ref(woken.machineId, made.volumeId), IMAGE)).toEqual(woken);

    await t.provider.stop(t.ref(woken.machineId, made.volumeId));
    for (const type of ["cx33", "cx43", "cpx32", "cpx42"]) t.api.unavailable.add(`${type}@fsn1`);
    await expect(t.provider.start(t.ref(null, made.volumeId), IMAGE)).rejects.toThrow("No server of the sizes");
    expect(t.api.servers.size).toBe(0);
    expect(t.api.volumes.size).toBe(1);
  });

  it("an update is a new server on the new image (a boot script cannot change)", async () => {
    const t = setup();
    const made = await t.provider.create(t.spec);
    const updated = await t.provider.update(t.ref(made.machineId, made.volumeId), `${IMAGE}-2`, async () => expect(t.api.servers.size).toBe(0));
    expect(t.api.servers.size).toBe(1);
    expect(updated.machineId).not.toBe(made.machineId);
    expect([...t.api.servers.values()][0]!.user_data).toContain(`docker pull '${IMAGE}-2'`);
  });

  it("a snapshot images the running server (Hetzner has no volume snapshots); asleep it asks to wake first", async () => {
    const t = setup();
    const made = await t.provider.create(t.spec);
    const snap = await t.provider.snapshot(t.ref(made.machineId, made.volumeId));
    expect(t.api.images.get(Number(snap.snapshotId))).toMatchObject({ type: "snapshot", labels: { "aftermath-host": "c-Host_0001" } });
    await t.provider.stop(t.ref(made.machineId, made.volumeId));
    await expect(t.provider.snapshot(t.ref(null, made.volumeId))).rejects.toThrow("Wake it first");
  });

  it("destroy removes server, volume, address and snapshots, and can run again", async () => {
    const t = setup();
    const made = await t.provider.create(t.spec);
    await t.provider.snapshot(t.ref(made.machineId, made.volumeId));
    await t.provider.destroy(t.ref(made.machineId, made.volumeId));
    expect([t.api.servers.size, t.api.volumes.size, t.api.ips.size, t.api.images.size]).toEqual([0, 0, 0, 0]);
    await t.provider.destroy(t.ref(null, made.volumeId));
  });

  it("is set up from the Worker's env only when HETZNER_TOKEN is set; locations and types come from env", () => {
    const fetchFn = (() => Promise.reject(new Error("no network"))) as typeof fetch;
    expect(providerFromEnv({} as Env, fetchFn)).toBeNull();
    expect(providerFromEnv({ HETZNER_TOKEN: " " } as Env, fetchFn)).toBeNull();
    const p = providerFromEnv({ HETZNER_TOKEN: "t", HETZNER_LOCATIONS: "nbg1, ash" } as Env, fetchFn)!;
    expect(p.name).toBe("hetzner");
    expect(p.regions).toEqual(["nbg1", "ash"]);
    expect(providerFromEnv({ HETZNER_TOKEN: "t" } as Env, fetchFn)!.regions).toEqual(["hel1", "fsn1", "nbg1"]);
  });
});

describe("the boot script", () => {
  it("quotes every value; only well-formed names become env; a filesystem is made only on an empty volume", () => {
    const script = cloudInit({ volumeId: "42", image: "img:1", publicHost: "h.example", env: { AFTERMATH_HOST_ID: "x'; rm -rf / #", "bad name": "v" } });
    expect(script).toContain(`-e AFTERMATH_HOST_ID='x'\\''; rm -rf / #'`);
    expect(script).not.toContain("bad name");
    expect(script).toContain('blkid "$DEV" >/dev/null 2>&1 || mkfs.ext4 -q "$DEV"');
    expect(script).not.toContain("> $SECRETS/control-token");
    expect(script.startsWith("#!/bin/bash\n")).toBe(true);
  });

  it("gives the sandbox what it needs, closes SSH, and pulls the image only when the OS image lacks it", () => {
    const script = cloudInit({ volumeId: "42", image: "img:1", publicHost: "h.example", env: {} });
    const run = script.split("\n").find((l) => l.startsWith("docker run -d --name aftermath "))!;
    for (const o of ["seccomp", "apparmor", "systempaths"]) expect(run).toContain(`--security-opt ${o}=unconfined`);
    expect(script).toContain("kernel.apparmor_restrict_unprivileged_userns=0");
    expect(script).toContain("systemctl disable --now ssh.socket ssh.service");
    expect(script).toContain("docker image inspect 'img:1' >/dev/null 2>&1 || docker pull 'img:1'");
    expect(spawnSync("bash", ["-n"], { input: script, encoding: "utf8" })).toMatchObject({ status: 0, stderr: "" });
  });

  it("starts Caddy beside the image's pull, and still fails when Caddy does not start", () => {
    const script = cloudInit({ volumeId: "42", image: "img:1", publicHost: "h.example", env: {} });
    const lines = script.split("\n");
    const caddy = lines.findIndex((l) => l.startsWith("docker run -d --name caddy "));
    expect(lines[caddy]).toMatch(/ caddy:2 &$/);
    expect(lines.indexOf("cat > /etc/aftermath.caddyfile <<'CADDYFILE'")).toBeLessThan(caddy);
    expect(lines[caddy + 1]).toBe("CADDY=$!");
    expect(caddy).toBeLessThan(lines.findIndex((l) => l.includes("docker pull 'img:1'")));
    expect(caddy).toBeGreaterThan(lines.findLastIndex((l) => l.includes("iptables -I DOCKER-USER")));
    expect(lines).toContain('wait "$CADDY"');
  });

  it("mounts the volume at every boot and starts Docker only once it is mounted", () => {
    const script = cloudInit({ volumeId: "42", image: "img:1", publicHost: "h.example", env: {} });
    expect(script).toContain('echo "$DEV $MNT ext4 discard,nofail,defaults 0 2" >> /etc/fstab');
    expect(script).toContain("RequiresMountsFor=/mnt/aftermath");
    const unit = script.indexOf("RequiresMountsFor");
    expect(unit).toBeGreaterThan(-1);
    expect(unit).toBeLessThan(script.indexOf("docker run -d --name aftermath"));
  });

  it("keeps the containers away from the metadata service (it serves the first-boot script with the control token)", () => {
    const script = cloudInit({ volumeId: "42", image: "img:1", publicHost: "h.example", env: {}, secret: { AFTERMATH_CONTROL_TOKEN: "t0ken" } });
    const rule = "iptables -I DOCKER-USER -d 169.254.169.254/32 -j DROP";
    // On every Docker start (the drop-in) and now, before the first container runs.
    expect(script).toContain(`ExecStartPost=/bin/sh -c 'iptables -C DOCKER-USER -d 169.254.169.254/32 -j DROP 2>/dev/null || ${rule}'`);
    expect(script.lastIndexOf(rule)).toBeLessThan(script.indexOf("docker run -d --name aftermath"));
  });

  it("refuses (as Hetzner does) a label value or a server name that ends in - or _", async () => {
    const t = setup();
    await expect(t.provider.create({ ...t.spec, hostId: "c-abcdef0123456_" })).rejects.toThrow("invalid_input");
    expect([t.api.servers.size, t.api.volumes.size, t.api.ips.size]).toEqual([0, 0, 0]);
  });

  it("lists only its own deployment's servers for the sweep, never another deployment's, never volumes; none without a deployment id", async () => {
    const api = fakeHetzner();
    const prod = hetznerProvider({ token: TOKEN, fetch: api.fetch, sleep: async () => undefined, deployment: "prod" });
    const staging = hetznerProvider({ token: TOKEN, fetch: api.fetch, sleep: async () => undefined, deployment: "staging" });
    const bare = hetznerProvider({ token: TOKEN, fetch: api.fetch, sleep: async () => undefined });
    const spec = { hostId: "c-0123456789abcdef", region: "fsn1", size: SIZES.standard, image: IMAGE, env: ENV, secret: {} };
    await prod.create(spec);
    const asleep = await staging.create({ ...spec, hostId: "c-fedcba9876543210" });
    await staging.stop({ hostId: "c-fedcba9876543210", region: "fsn1", size: SIZES.standard, machineId: asleep.machineId, volumeId: asleep.volumeId, env: ENV });
    expect([...api.volumes.values()].map((v) => v.labels["aftermath-deployment"]).sort()).toEqual(["prod", "staging"]);
    expect(await prod.serverHostIds()).toEqual(["c-0123456789abcdef"]);
    // Staging's host is asleep: a volume and no server. Nothing of it is listed for the sweep.
    expect(await staging.serverHostIds()).toEqual([]);
    expect(await bare.serverHostIds()).toEqual([]);
  });

  it("names hosts <ip with dashes>.sslip.io by default", async () => {
    const api = fakeHetzner();
    const p = providerFromEnv({ HETZNER_TOKEN: TOKEN } as Env, api.fetch)!;
    const made = await p.create({ hostId: "c-0123456789abcdef", region: "fsn1", size: SIZES.standard, image: IMAGE, env: ENV, secret: {} });
    expect(made.publicHost).toMatch(/^203-0-113-\d+\.sslip\.io$/);
  });
});
