import { describe, expect, it } from "vite-plus/test";
import { cleanup } from "../src/app.js";
import { setup } from "./harness.js";

type World = Awaited<ReturnType<typeof setup>>;

const NOISE_PUB = "Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmE=";
const mac = { name: "Ada's MacBook", noisePub: NOISE_PUB, routes: [{ kind: "tailscale", host: "100.64.0.1", port: 7443 }] };

const put = (w: World, token: string, hostId: string, body: unknown = mac) =>
  w.call(`/directory/macs/${hostId}`, { method: "PUT", body: JSON.stringify(body), headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });
const list = async (w: World, token: string) =>
  ((await (await w.call("/directory/macs", { headers: { authorization: `Bearer ${token}` } })).json()) as { macs: { hostId: string; name: string; routes: unknown }[] }).macs;
const del = (w: World, token: string, hostId: string) => w.call(`/directory/macs/${hostId}`, { method: "DELETE", headers: { authorization: `Bearer ${token}` } });

describe("/directory/macs", () => {
  it("needs an access token: none, an ID token, an expired one are refused", async () => {
    const w = await setup();
    const t = await w.tokensFor();
    expect((await w.call("/directory/macs")).status).toBe(401);
    expect((await w.call("/directory/macs", { headers: { authorization: `Bearer ${t.id_token}` } })).status).toBe(401);
    expect((await put(w, t.id_token, "host-0001")).status).toBe(401);
    w.advance(3601);
    expect((await w.call("/directory/macs", { headers: { authorization: `Bearer ${t.access_token}` } })).status).toBe(401);
  });

  it("a Mac writes its row, refreshes it, and the account lists it", async () => {
    const w = await setup();
    const t = await w.tokensFor();
    const written = await put(w, t.access_token, "host-0001");
    expect(written.status).toBe(200);
    expect(await list(w, t.access_token)).toEqual([{ hostId: "host-0001", ...mac, updatedAt: w.nowS(), relay: { url: "https://auth.example.test" } }]);
    w.advance(60);
    expect((await put(w, t.access_token, "host-0001", { ...mac, name: "Renamed" })).status).toBe(200);
    expect((await list(w, t.access_token)).map((m) => m.name)).toEqual(["Renamed"]);
  });

  it("a host id is bound to the account that wrote it first: another account cannot overwrite, see or delete it", async () => {
    const w = await setup();
    const ada = await w.tokensFor({ sub: "g-ada", email: "ada@example.com", email_verified: true });
    const eve = await w.tokensFor({ sub: "g-eve", email: "eve@example.com", email_verified: true });
    expect((await put(w, ada.access_token, "host-0001")).status).toBe(200);
    expect((await put(w, eve.access_token, "host-0001", { ...mac, name: "Hijacked" })).status).toBe(403);
    expect(await list(w, eve.access_token)).toEqual([]);
    expect((await del(w, eve.access_token, "host-0001")).status).toBe(404);
    expect((await list(w, ada.access_token)).map((m) => m.name)).toEqual(["Ada's MacBook"]);
  });

  it("a phone's token reads the directory but cannot write or delete a Mac's row", async () => {
    const w = await setup();
    const desktop = await w.tokensFor();
    await put(w, desktop.access_token, "host-0001");
    const flow = await w.webSignIn("google", { clientId: "aftermath-ios", redirectUri: "aftermath://auth/callback" });
    const phone = (await (
      await w.form("/token", { grant_type: "authorization_code", code: flow.code!, code_verifier: flow.verifier, client_id: "aftermath-ios", redirect_uri: "aftermath://auth/callback" })
    ).json()) as { access_token: string };
    expect((await list(w, phone.access_token)).map((m) => m.name)).toEqual(["Ada's MacBook"]);
    expect((await put(w, phone.access_token, "host-0001", { ...mac, name: "Hijacked" })).status).toBe(403);
    expect((await del(w, phone.access_token, "host-0001")).status).toBe(403);
    expect((await list(w, desktop.access_token)).map((m) => m.name)).toEqual(["Ada's MacBook"]);
  });

  it("DELETE removes the account's own row", async () => {
    const w = await setup();
    const t = await w.tokensFor();
    await put(w, t.access_token, "host-0001");
    expect((await del(w, t.access_token, "host-0001")).status).toBe(204);
    expect(await list(w, t.access_token)).toEqual([]);
    expect((await del(w, t.access_token, "host-0001")).status).toBe(404);
  });

  it("rows not refreshed for 30 days drop out of the list, and the host id is free again", async () => {
    const w = await setup();
    const ada = await w.tokensFor({ sub: "g-ada", email: "ada@example.com", email_verified: true });
    await put(w, ada.access_token, "host-0001");
    await put(w, ada.access_token, "host-0002");
    w.advance(30 * 24 * 60 * 60 - 10);
    const fresh = await w.tokensFor({ sub: "g-ada", email: "ada@example.com", email_verified: true });
    await put(w, fresh.access_token, "host-0002");
    w.advance(20);
    expect((await list(w, fresh.access_token)).map((m) => m.hostId)).toEqual(["host-0002"]);

    const eve = await w.tokensFor({ sub: "g-eve", email: "eve@example.com", email_verified: true });
    expect((await put(w, eve.access_token, "host-0001")).status).toBe(200);
    expect((await put(w, eve.access_token, "host-0002")).status).toBe(403);
  });

  it("refuses malformed rows", async () => {
    const w = await setup();
    const t = await w.tokensFor();
    for (const [hostId, body] of [
      ["short", mac],
      ["host-0001", { ...mac, name: "" }],
      ["host-0001", { ...mac, name: "x".repeat(101) }],
      ["host-0001", { ...mac, noisePub: "not a key!" }],
      ["host-0001", { ...mac, routes: "tailscale" }],
      ["host-0001", { ...mac, routes: Array.from({ length: 33 }, () => "r") }],
      ["host-0001", [mac]],
    ] as const) {
      expect((await put(w, t.access_token, hostId, body)).status, JSON.stringify(body).slice(0, 40)).toBe(400);
    }
  });

  it("the daily cleanup deletes ended links and tokens, and Macs 30 days unrefreshed", async () => {
    const w = await setup();
    const t = await w.tokensFor();
    await put(w, t.access_token, "host-0001");
    w.advance(91 * 24 * 60 * 60);
    await cleanup(w.env, w.nowS() * 1000);
    for (const table of ["refresh_tokens", "macs", "email_links"]) expect(w.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n).toBe(0);
    expect(w.sqlite.prepare("SELECT COUNT(*) AS n FROM accounts").get()!.n).toBe(1);
  });
});
