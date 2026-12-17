# Relay (standalone)

Phones and other Macs reach a host Mac from any network through a relay room: the Mac keeps one
WebSocket open to its room, a device opens another, and the room forwards the bytes between them.
The bytes are Aftermath's Noise IK channel, end to end: the relay holds no key and stores nothing
but presence and the pending rendezvous.

The protocol and the room logic live in `packages/relay` and run in two places:

- **The auth Worker** (default): one Durable Object per host Mac (`RelayObject`, SQLite-backed, so
  the Workers Free plan works), using the WebSocket Hibernation API. Nothing to run.
- **This service**: the same rooms in one Node process, for our own server.

Both pass the same conformance suite (`packages/relay/test/conformance.ts`).

## Run

```sh
docker build -f infra/relay/Dockerfile -t aftermath-relay .
docker run -d --restart unless-stopped -p 8787:8787 \
  -e RELAY_ISSUER=https://auth.getaftermath.co \
  -e RELAY_STATS_TOKEN=change-me \
  aftermath-relay
```

| Variable | Default | |
| --- | --- | --- |
| `RELAY_PORT` | `8787` | Plain HTTP and WebSocket port. Put TLS in front (Caddy). |
| `RELAY_ISSUER` | `https://auth.getaftermath.co` | The auth Worker whose tickets are admitted (its `/jwks`, refreshed every 10 minutes). |
| `RELAY_STATS_TOKEN` | unset | Bearer for `GET /stats` (relayed messages, bytes, rooms, hosts online, devices connected). |

`GET /healthz` answers 200.

## Move the apps to it

Set the Worker's `RELAY_URL` var to the service's public origin (for example
`https://relay.getaftermath.co`). The directory (`GET /directory/macs`) and `/relay/ticket` hand
that URL to every app, so no app update is needed. Tickets are still minted by the Worker.

## Admission

- `POST /relay/ticket` on the Worker (`{ hostId, role }`, an access token): a one-minute ES256
  ticket. `host`: the Mac's own account, from the desktop app. `client`: the same account, or an
  account the Mac lists in its directory row's `relayAccess` (paired devices, invited guests).
- The room admits a ticket for its own host id only, before it expires; a Mac's data socket
  proves itself with the one-time key the room sent on the Mac's control socket. Everything else
  is closed (`4401`).
- Per account: tickets are rate-limited on the Worker (`RELAY_LIMITER`) and connects on this
  service (60 a minute). Per session: 1 GiB each way, then the room ends it and the device reconnects.
- Without a ticket, a data socket's `sid` and `key` must have their shapes, and on the Worker its
  IP is limited (`relay-data:<ip>`) and the host id must have a live directory row: no room is
  made for an id nobody wrote, and a refused socket writes nothing.

## Why this design (research, 2026-12-16)

### Cloudflare costs and limits

Figures are from developers.cloudflare.com (Durable Objects pricing and limits, Workers pricing,
Realtime pricing). Check them again before relying on them.

| | Workers Free | Workers Paid ($5/month) |
| --- | --- | --- |
| Durable Objects | SQLite-backed only | SQLite- or KV-backed |
| DO requests | 100,000 / day | 1M / month included, then $0.15 / M |
| DO duration | 13,000 GB-s / day | 400,000 GB-s / month included, then $12.50 / M GB-s |
| Over the limit | further calls fail until 00:00 UTC | billed |

- **WebSockets:** each connect is one request. Incoming messages bill at **20:1** (20 messages =
  1 request); outgoing messages and protocol pings are free.
- **Hibernation:** with the Hibernation API (`ctx.acceptWebSocket`) an object with no traffic
  sleeps. Its sockets stay connected and **no duration is billed**; the next message wakes it.
  Plain `accept()` bills duration for as long as a socket is open. The room keeps every bit of
  its state in the sockets' attachments, so a wake rebuilds it.
- **Cloudflare TURN:** $0.05 / GB egress after 1,000 GB / month (shared with the SFU). It relays
  ICE/WebRTC traffic, so it needs a WebRTC stack on both ends.
- **Our cost:**
  - An idle Mac's control socket costs nothing (hibernating; its 25 s ping is a free protocol ping).
  - While an agent streams, each end sends at most ~25 messages/s (40 ms coalescing), about
    4,500 billed requests per streaming hour. The free tier then covers ~20 streaming hours a day,
    and Paid's included million covers ~200 hours a month.
  - The object is awake only while messages flow.
  - Hence the choice: our own Durable Object relay, with no new dependency in either app.

### How widely used remote-access tools run their relays

- Most try a **direct path first** (NAT traversal with STUN, hole punching) and fall back to
  **their own relays**, reached over TLS/WebSocket on port 443 so that strict networks pass them.
- The relay is a dumb forwarder addressed by each node's key or id. Payloads are end-to-end
  encrypted, so the relay sees ciphertext only; some use TURN instead.
- Ours has the same shape without the direct step: Noise IK runs end to end, and the room
  forwards bytes.

### The iPhone in the background

- iOS suspends an app's sockets (URLSessionWebSocketTask included) shortly after it leaves the
  foreground: about 30 s with a background task, otherwise at once.
- Without a VoIP or Network Extension entitlement, nothing holds a socket open in the background.
- So the phone does not keep its relay session in the background. Alerts arrive over APNs as
  before, and the connection redials (LAN, Tailscale, then the relay) when the app returns.

### How the Mac stays reachable

- While remote access is on, the Mac keeps one control socket in its room.
- Each connect uses a fresh host ticket. A WebSocket ping every 25 s keeps NATs open.
- After a dropped socket it reconnects on the link backoff (up to 5 s). After a refused ticket,
  or a socket that never opened, it waits 30 s, 1 min, then 2 min.
- Its directory row, written daily and on every change, lists `relayAccess`.

### Direct peer-to-peer before the relay (AFT-551)

- **Signalling:** once a session is paired, `ready` says `"signal": true`, and the room forwards
  `{"t":"signal","d":…}` text (at most 4 KB) between the device and the Mac, untouched. A device
  sends one only after a `ready` that says so; any other text still ends the session. **The auth
  Worker must be redeployed** for its Durable Object to forward signals; until then every session
  stays relayed.
- **Candidates:** each end opens a fresh UDP socket and offers its interface addresses and what a
  public STUN server saw (`stun.cloudflare.com:3478`, `stun.l.google.com:19302`), with an 8-byte
  path token the device picks.
- **Punch:** both send role-tagged PROBEs to every candidate of the other every 100 ms; the device
  takes the first address a PROBE_ACK comes from, within 2.5 s of `ready`, and closes the relay
  session. Otherwise (a symmetric NAT, a strict carrier) the same session carries Noise as before,
  and that host is not punched again for 10 minutes.
- **Stream:** Noise IK runs over a small reliable stream on that UDP path (numbered segments,
  cumulative and selective acks, a retransmit timeout, a keepalive every 10 s, RST on close):
  `packages/server/src/remote/direct/` on the Mac, `AftermathKit/Noise/DirectPath.swift` on the
  iPhone, the same wire. The route shows "Direct". Neither the relay nor STUN sees a key.
- **Why our own UDP transport, not WebRTC:** no native dependency on the Mac and no 10–20 MB
  framework on iOS; Noise already gives encryption and identity, so only reliability and NAT
  traversal were missing.
