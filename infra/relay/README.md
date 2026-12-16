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
  service (60 a minute). Per session: 1 GiB, then the room ends it and the device reconnects.
