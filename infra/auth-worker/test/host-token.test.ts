import { describe, expect, it } from "vite-plus/test";
import { claims, header, ISSUER, setup } from "./harness.js";

/*
 * Cloud 2: `POST /host-token` mints a short admission token for one host and one client key, so a
 * host that receives it can neither present it to another host nor use it with another key.
 */
const NONCE = "A".repeat(43);
const ask = (w: Awaited<ReturnType<typeof setup>>, token: string, body: unknown) =>
  w.call("/host-token", { method: "POST", body: JSON.stringify(body), headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } });

describe("/host-token", () => {
  it("mints a token whose audience is that host alone, bound to the caller's nonce, for two minutes", async () => {
    const w = await setup();
    const t = await w.tokensFor();
    const response = await ask(w, t.access_token, { hostId: "abcdefgh", nonce: NONCE });
    expect(response.status).toBe(200);
    const { token } = (await response.json()) as { token: string };
    expect(header(token)).toMatchObject({ alg: "ES256", typ: "aftermath-host+jwt" });
    const c = claims(token);
    expect(c).toMatchObject({ iss: ISSUER, aud: "aftermath-host:abcdefgh", nonce: NONCE, client_id: "aftermath-desktop" });
    expect(c.sub).toBe(claims(t.id_token).sub);
    expect(c.exp).toBe(w.nowS() + 120);
  });

  it("needs an access token (an ID token is refused) and a well-formed host id and nonce", async () => {
    const w = await setup();
    const t = await w.tokensFor();
    expect((await ask(w, t.id_token, { hostId: "abcdefgh", nonce: NONCE })).status).toBe(401);
    expect((await w.call("/host-token", { method: "POST", body: "{}" })).status).toBe(401);
    expect((await ask(w, t.access_token, { hostId: "Not-A-Host", nonce: NONCE })).status).toBe(400);
    expect((await ask(w, t.access_token, { hostId: "abcdefgh", nonce: "short" })).status).toBe(400);
  });
});
