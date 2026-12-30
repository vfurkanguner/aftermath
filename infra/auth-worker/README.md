# Aftermath auth Worker

A small OpenID Connect provider for Aftermath's own apps. It signs people in
with Google, Sign in with Apple or an email link, gives the apps their own tokens, and keeps the
account's list of Macs. Provider secrets live only here, as Worker secrets, never in an app.

It is not cloud hosting: projects, chats, code and phone↔Mac traffic never reach it. It stores
accounts, identities, refresh tokens (hashed), email links (hashed), the Mac directory and the
artifacts an account shares by link, nothing else. Observability is off and the code never logs.

## Endpoints

| Path | What |
| --- | --- |
| `GET /.well-known/openid-configuration` | Discovery (issuer = this Worker's origin). |
| `GET /jwks` | Public signing keys (current, and the previous one during a rotation). |
| `GET /authorize` | Authorization code + PKCE S256. One page: Continue with Apple · Continue with Google · Email me a link (each only when set up). `provider=apple\|google\|email` skips the page. |
| `POST /token` | `authorization_code` (with `code_verifier`), `refresh_token` (rotated on every use), and `urn:aftermath:params:oauth:grant-type:apple-id-token` (iOS native Sign in with Apple). |
| `POST /revoke` | RFC 7009: revokes a refresh token and every token rotated from the same sign-in. |
| `GET /done?result=<word>` | Where a desktop sign-in ends, after the app's loopback step: a branded page (`signed-in`, `linked`, `pair-verified`, `refused`, `cancelled`, `failed`; anything else reads as `failed`). A sign-in that went through opens `aftermath://signed-in` at once (the browser asks first); an "Open Aftermath" button is the same link. Never a token, code or email in its URL. |
| `GET /userinfo` | `sub`, `email`, `email_verified` for an access token. |
| `GET /callback/google`, `POST /callback/apple` | Provider return URLs. |
| `GET /email`, `POST /email/start`, `GET`/`POST /email/verify` | Email links (only with `EMAIL_ENABLED=1`). |
| `GET /directory/macs` | The account's Macs refreshed in the last 30 days, and its and its teams' cloud hosts that reported their key. Bearer access token. |
| `PUT /directory/macs/<hostId>` | `{ "name", "noisePub", "routes": [...] }`. A host id belongs to the account that first wrote it; another account gets 403 until the row has gone 30 days unrefreshed. |
| `DELETE /directory/macs/<hostId>` | Removes the account's own row (404 otherwise). |
| `POST /relay/ticket` | `{ "hostId", "role": "host" \| "client" }`: a one-minute relay ticket and the relay `url`. `host`: the desktop app of the account that owns the Mac's row. `client`: that account, or one the Mac lists in its row's `relayAccess`. Anyone else: 403. |
| `GET /relay/<hostId>` | The Mac's relay room (WebSocket): `?ticket=`, or the Mac's data socket `?sid=&key=`. A bad or missing ticket is refused here (401) before the Durable Object is touched. See "Relay". |
| `GET /relay/<hostId>/stats` | The room's counters (relayed messages, bytes, admitted, refused) and presence (Mac online, devices paired and waiting). The Mac's owner only. |
| `POST /shares`, `PUT`/`DELETE /shares/<id>` | Desktop app token only. Shares an artifact by link, replaces what the link shows, ends it. The body is one line of JSON (kind, title, screens, files with their sizes) and then the files' bytes; at most 32 MB. See "Sharing". |
| `GET`, `PATCH /shares/<id>` | Desktop app token of the link's owner. Who the link opens for: `{ "access": "invited" \| "team" \| "account" \| "anyone", "teamId"?, "add"?: [email], "remove"?: [email] }`. People added get an email (5 a day to one address, 100 a day per owner); the answer's `unsent` lists those who got none. |
| `POST /push/devices` | iPhone app token only. `{ "token": "<APNs hex>", "hostIds": [...] }`: registers the phone's APNs device token under the account with the hosts it is paired to (a later call replaces them). |
| `POST /push/devices/verify` | iPhone app token only. `{ "token", "code" }`: confirms the account's row with the one-time code the Worker pushed to the token (silent push, key `aftermath-push-challenge`, valid 10 minutes). Only confirmed rows can be pushed to. |
| `DELETE /push/devices` | iPhone app token only. `{ "token" }`: removes the account's own row (404 otherwise). |
| `POST /push/send` | Desktop app token, or a managed cloud host's control token (then only as itself, to confirmed phones of the accounts it admits). `{ "hostId", "token", "live"?, "priority": 5\|10, "collapseId"?, "payload": "<APNs JSON body: placeholder alert + sealed e>" }`. With `live` (a Live Activity's push token of that phone) it goes there, with a payload whose `content-state` is only a sealed `e`. Sent when the device is the same account's, or lists `hostId` among its paired hosts and that host is the sender's own Mac; anything else (an unknown token too) is 403. The Worker signs with the one APNs key and sends to APNs production (`apns-topic` `co.getaftermath.ios`), answering `{ "status", "reason"? }` from Apple. A 410 (or `BadDeviceToken`, `Unregistered`) deletes the token and answers 410. Rate limited per account and per device (429). |

### Push

Released Macs hold no APNs key: a signed-in Mac sends through `/push/send`. The payload the Mac hands
over is a fixed placeholder alert ("Aftermath" / "New activity") and an envelope sealed
to the phone's own push key, so neither the Worker nor Apple reads what it says. Device tokens and
payloads are never logged; tokens not registered again for 90 days are deleted by the daily cleanup.
The Worker enforces this: it relays only that placeholder alert (`aps.alert` exactly "Aftermath" /
"New activity" or "Answered", categories `APPROVAL`/`TURN`) and the sealed `e`, nothing else. A
device token is no secret (every Mac a phone pairs with holds it), so a registration proves
possession: the Worker pushes a one-time code to the token by silent push, and the row counts only
once the same account posts that code back (`/push/devices/verify`). Registrations are one row per
(token, account): an account that registers a token it learned gets its own row, never the phone's
own account's, and that row stays unconfirmed (the code goes to the phone, not to it), so it can
push nothing.
Owner mode stays in the app: a headless server not signed in uses a key pasted in its Settings.

### Sharing

An artifact the owner shares is copied to R2 (one object per share, `aftermath-shares`); artifacts
that are not shared never leave the Mac. `https://share.getaftermath.co/<id>` shows it to whoever the
owner chose: only people invited (by verified email; how a new link starts), an organization's members,
or anyone with the link, without a sign-in. Links from before the choice stay open to every signed-in
account. Narrowing it ends open pages too. That host is this Worker too, but answers nothing
else, and the sign-in's host never shows a share: what people share must not sit at the address where
Aftermath asks for a sign-in. The files run in sandboxed frames that reach no network. Ending a share
deletes its files; open pages lose them at once.

Set up once, **before the first deploy that has the binding** (a deploy fails without the bucket):
`npx wrangler r2 bucket create aftermath-shares`. The deploy makes `share.getaftermath.co` itself. The
workflow's `CLOUDFLARE_API_TOKEN` needs *Workers R2 Storage: Edit*. Without `SHARES` or `SHARE_URL`
the routes answer 503 and the rest works.

### Hooks

What starts an automation from outside. `POST https://hooks.getaftermath.co/w/<id>` takes a webhook's
call (64 KB, its secret as a bearer token, in `x-aftermath-secret`, or as a URL's password) and keeps it
until the Mac whose automation it is asks for it (`POST /hooks/pull`), 7 days at most. More than 60
calls in a minute pause the address until its owner turns it on. That host answers nothing else; the
deploy makes it. Without `HOOK_URL` the addresses are on the sign-in's host.

### Slack

Off (503) until three secrets are there. Set up once:

1. https://api.slack.com/apps, *Create New App*, from scratch, named Aftermath.
2. *OAuth & Permissions*: redirect URL `https://auth.getaftermath.co/slack/callback`; bot scopes
   `app_mentions:read channels:history channels:read chat:write groups:history groups:read users:read`.
3. `npx wrangler secret put` for `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` and `SLACK_SIGNING_SECRET`
   (*Basic Information*).
4. *Event Subscriptions*: request URL `https://auth.getaftermath.co/slack/events`; bot events
   `app_mention message.channels message.groups app_uninstalled tokens_revoked`.
5. *Manage Distribution*: public, so workspaces other than ours can add it.

Workspaces' tokens are encrypted with a key derived from the client secret: a new client secret signs
every workspace out.

### Clients

Public clients only: no client secret, PKCE S256 required, `state` required.

- `aftermath-desktop`: redirect `http://127.0.0.1:<port>/<path>` or `http://localhost:<port>/<path>`
  (RFC 8252 loopback, any port, explicit port, no fragment).
- `aftermath-ios`: redirect exactly `aftermath://auth/callback`.

- `aftermath-share`: a browser opening a shared artifact; redirect exactly `<SHARE_URL>/callback`. It gets
  a code that only the share host reads, and `/token` refuses it.

Any other client or redirect is refused on a page, never redirected to.

### Tokens

- **ID token**: ES256 JWT, `iss` = Worker URL, `aud` = client id, `sub` = Aftermath account id,
  `email`, `email_verified`, `nonce` when sent; 10 minutes.
- **Access token**: ES256 JWT (`typ` `at+jwt`), `aud` = Worker URL, `scope` `directory`, 1 hour.
- **Refresh token**: opaque, only its SHA-256 in D1, 90 days, rotated on use. Presenting a used one
  revokes the whole line (someone has a copy).
- **Authorization code**: 2 minutes, one use (a second use also revokes what the first gave).

### Native Sign in with Apple (iOS)

The app creates a random raw nonce, sets `request.nonce = hex(SHA-256(raw))` on its
`ASAuthorizationAppleIDRequest`, then posts to `/token`:

```
grant_type=urn:aftermath:params:oauth:grant-type:apple-id-token
client_id=aftermath-ios
id_token=<identityToken from Apple>
nonce=<raw nonce>
```

The Worker checks Apple's signature (Apple's JWKS), `iss`, `aud` = `APPLE_BUNDLE_ID`, expiry and the
nonce, and answers like any other token request.

### Accounts

`sub` is a random id. A provider identity maps to one account; a new identity joins an existing
account only when both carry the same **verified** email. Apple private-relay addresses therefore
make their own account.

## Deploy (owner, once)

Run everything from this folder. After the first setup, `.github/workflows/deploy-auth-worker.yml` tests and deploys every change on main (migrations, then the Worker).

1. `npm install` (installs `wrangler`), then `npx wrangler login`.
2. **D1:** `npx wrangler d1 create aftermath-auth`, and put the printed `database_id` into
   `wrangler.jsonc`. Then apply the schema: `npx wrangler d1 migrations apply aftermath-auth --remote`
   (`npm run migrate`). Later migrations go in `migrations/` and are applied the same way.
3. **Domain:** set `routes` in `wrangler.jsonc`, e.g.
   `[{ "pattern": "auth.example.com", "custom_domain": true }]`. `workers_dev` stays off: the
   issuer is the request's origin, so the Worker must have one host.
4. **Secrets** (below): `npx wrangler secret put <NAME>` for each.
5. `npx wrangler deploy` (`npm run deploy`).
6. Check `https://<worker host>/.well-known/openid-configuration` and `/jwks`.
7. Aftermath uses `https://auth.getaftermath.co` by default; for another host, build (or run) it with
   `AFTERMATH_AUTH_URL=https://<worker host>` (`none`: no account sign-in).

## Secrets and vars

A provider whose values are missing is not offered (its button is not shown and its routes refuse).

| Name | Kind | What |
| --- | --- | --- |
| `SIGNING_KEY` | secret, **required** | P-256 private JWK that signs every token. Make one with `node scripts/generate-signing-key.mjs \| npx wrangler secret put SIGNING_KEY` (prints the public half on stderr; keep it for the next rotation). |
| `SIGNING_KEY_PREVIOUS` | secret, optional | During a rotation: the previous key's **public** JWK, so tokens it signed still verify via `/jwks`. Remove it after a day (longer than any ID/access token lives). |
| `GOOGLE_CLIENT_ID` | secret | Google OAuth client id (web application). |
| `GOOGLE_CLIENT_SECRET` | secret | Its client secret. |
| `APPLE_SERVICES_ID` | secret | Sign in with Apple Services ID (web flow `client_id`), e.g. `com.example.aftermath.signin`. |
| `APPLE_TEAM_ID` | secret | Apple Developer Team ID. |
| `APPLE_KEY_ID` | secret | Key ID of the Sign in with Apple key. |
| `APPLE_PRIVATE_KEY` | secret | That key's `.p8` file, whole text: `npx wrangler secret put APPLE_PRIVATE_KEY < AuthKey_XXXX.p8`. |
| `APPLE_BUNDLE_ID` | secret | The iOS app's bundle id: audience of native Sign in with Apple tokens. Without it the native grant is refused. |
| `EMAIL_ENABLED` | var | `"1"` turns email links on (in `wrangler.jsonc` `vars`, default `"0"`). |
| `EMAIL_FROM` | secret or var | Sender: `signin@example.com` or `Aftermath <signin@example.com>`, on a domain onboarded to Email Sending. |
| `APNS_PRIVATE_KEY` | secret | The APNs key's `.p8` text (Production, topic `co.getaftermath.ios`): `npx wrangler secret put APNS_PRIVATE_KEY < AuthKey_XXXX.p8`. Without it `/push/send` answers 503. |
| `APNS_KEY_ID` | secret | That key's Key ID. |
| `APNS_TEAM_ID` | secret | The Apple Developer Team ID the key belongs to. |
| `APNS_TOPIC` | var, optional | The `apns-topic`; default `co.getaftermath.ios`. |
| `RELAY_URL` | var, optional | Where devices reach relay rooms when the relay runs elsewhere (our own server, `infra/relay`). Unset: this Worker. |

Bindings (in `wrangler.jsonc`): `DB` (D1), `EMAIL` (`send_email`), `EMAIL_IP_LIMITER`,
`TOKEN_LIMITER`, `PUSH_ACCOUNT_LIMITER`, `PUSH_DEVICE_LIMITER` and `RELAY_LIMITER` (Workers Rate
Limiting), `RELAY` (the `RelayObject` Durable Object, SQLite-backed: its `migrations` entry creates
the class on the first deploy).

## Google console

Google Cloud console → APIs & Services → Credentials → Create credentials → OAuth client ID:

- Application type: **Web application**.
- Authorized redirect URI: `https://<worker host>/callback/google`.
- OAuth consent screen: scopes `openid` and `email` only.
- Put the client id and secret into `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`.

## Apple developer settings

developer.apple.com → Certificates, Identifiers & Profiles:

1. **App ID** of the iOS app (its bundle id → `APPLE_BUNDLE_ID`) with *Sign in with Apple* on, as a
   primary App ID.
2. **Services ID** (→ `APPLE_SERVICES_ID`) with *Sign in with Apple* on, **grouped with that primary
   App ID** (so the web flow and the iPhone get the same Apple user id and land on the same account).
   Configure: domain `<worker host>`, Return URL `https://<worker host>/callback/apple`.
3. **Key** with *Sign in with Apple* on, for the primary App ID: download the `.p8` once
   (→ `APPLE_PRIVATE_KEY`); its Key ID → `APPLE_KEY_ID`. Team ID (top right) → `APPLE_TEAM_ID`.

The Worker mints Apple's short-lived client secret from the key for each sign-in; nothing else is
needed. Apple posts its answer to `/callback/apple` (`form_post`), which this Worker handles itself
(it replaces the old `infra/apple-relay`).

## Email links (later, Workers Paid)

Email Sending is not on the Workers Free plan; Google and Apple work without it.

1. Workers Paid on the account.
2. Onboard the sender domain: `npx wrangler email sending enable example.com` (adds SPF/DKIM).
3. `npx wrangler secret put EMAIL_FROM` (e.g. `Aftermath <signin@example.com>`).
4. Set `"EMAIL_ENABLED": "1"` in `wrangler.jsonc` `vars`, and deploy.

A link works once, for 10 minutes, and only its hash is stored. Opening it shows a "Continue"
button; only that press uses the link (mail scanners that fetch links do not burn it). In the browser
that asked for the link (a `__Host-` cookie holds its hash) it signs in at once, without the button.

## Rate limits

- Email links: 3 per address per 10 minutes (counted in `email_links`), and `EMAIL_IP_LIMITER`
  (5 per minute per client IP).
- `/token` and `/revoke`: `TOKEN_LIMITER` (60 per minute per client IP).
- `/relay/ticket`: `RELAY_LIMITER` (60 per minute per account; the desktop app also stops asking
  for a host it was refused for a minute).

Client IPs only go to the rate limiter; they are never stored. Tune the limits in `wrangler.jsonc`.

## Relay

Phones and other devices reach a host Mac from any network through its relay room: one Durable
Object per Mac (`src/relay.ts`, hosting the shared protocol in `packages/relay`). The Mac keeps one
hibernatable WebSocket open to it; a device opens another with its ticket; the room hands the Mac a
one-time key, the Mac opens a data socket with it, and from then on the room forwards binary
messages between the two. Those bytes are the apps' Noise IK channel: the relay holds no key and
stores nothing but presence (the sockets' attachments) and its counters.

- Cost: the WebSocket Hibernation API keeps an idle Mac's socket free of duration charges, and the
  apps coalesce their writes over 40 ms (a Durable Object bills incoming messages, at 20:1).
- Limits: 32 sessions per room, 128 KiB per message, 1 GiB each way per session; text on a data path,
  binary before the room said ready, or a session past its cap is closed.
- Own server: the same rooms run as a Node service (`infra/relay`); set `RELAY_URL` to move the
  apps there. Tickets are still minted here.
- e2e: `e2e/relay-local-worker.spec.ts` runs this Worker in workerd (`wrangler`'s
  `unstable_startWorker`, local D1 and Durable Object) and connects through it.

## Cleanup

A daily cron (`triggers.crons`) deletes ended email links and refresh tokens, and Macs not refreshed
for 30 days. Accounts and identities stay. A second cron, every 5 minutes, is the cloud tick
("Cloud hosts").

## Cloud hosts (control plane)

Phase 3 of Aftermath Cloud.
Code in `src/cloud/`, tables in `migrations/0002_cloud.sql`. It stores host names, states,
provider ids, team roles, host time and spend counters; never code, chats, keys or secrets.

| Path | Who | What |
| --- | --- | --- |
| `GET /cloud/hosts` | any member | Your hosts and your teams' hosts: `state` (`waking`, `running`, `asleep`, `wake_failed`, `failed`, `removing`), `stateDetail` (why a wake or creation failed), `endpoint` (only while running), `updateAvailable`, `limitsReached`. `cloud.setUp` says whether this deployment has a provider. |
| `POST /cloud/hosts` | owner/admin | `{ name, teamId?, region?, size? }` (`size`: `standard`, 4 vCPU / 8 GB, the default, or `large`, 8 vCPU / 16 GB). Answers 202 at once with the host, `waking`; the provider's work (a minute or more) goes on after the answer (`waitUntil`). Creates the machine and its volume. The host gets `AFTERMATH_MACHINE_KIND=cloud`, `AFTERMATH_HOST_ID`, `AFTERMATH_AUTH_URL` and its control token (only its SHA-256 is kept here; at Hetzner the first boot writes it to the host's volume, see "Hetzner Cloud"). At most 3 per owner. |
| `GET`, `PATCH`, `DELETE /cloud/hosts/<id>` | view / owner, admin | Read; `{ name?, idleMinutes? }` (5–1440); remove the machine and its volume (409 `still_creating` while a creation may still be running, its first 5 minutes without a volume: the cron settles it first). |
| `POST /cloud/hosts/<id>/wake` | member+ | Opening it: starts a sleeping host (on the current image). Retrying a failed wake is the same call. |
| `POST /cloud/hosts/<id>/sleep` | member+ | Stops it now; the disk is kept. |
| `POST /cloud/hosts/<id>/snapshot` | owner/admin | A snapshot at the provider (Hetzner: an image of the running server's system disk; Hetzner has no volume snapshots). |
| `POST /cloud/hosts/<id>/update` | owner/admin | A running host restarts on `CLOUD_IMAGE`; a sleeping one gets it when it wakes. |
| `POST /cloud/host/boot` | a ready server (its own secret) | The boot script of the host it was given to (see "Ready servers"). 401 before that, two minutes after the first time, and once the host no longer waits for it. |
| `POST /cloud/host/heartbeat` | the host (control token) | `{ active, nextWakeAt?, noisePub?, seq?, spend?: [{ accountId, model, usd }] }` about once a minute. `seq` (required with spend) grows with every report, e.g. the host's Unix milliseconds; a report whose `seq` is not above the last counted one adds no spend, so a resent report counts once. Spend of an account that is no longer one of the host's (removed from the team before the report) counts for the host's owner. Answers `idleMinutes`, the accounts it admits (`members`), and `limitsReached`: the host starts no new runs for whom a reached limit covers until `resetsAt`. `noisePub` is the host's key, for the directory. Health only. |
| `GET /cloud/usage?teamId=&from=` | view | Host hours and model spend since `from` (default: this month) per host, member and model, `charges` (what the hosts' time costs their owner, in cents), and every limit with what was spent in its period. |
| `PUT /cloud/limits` | owner/admin | `{ teamId?, accountId?, period: daily\|weekly\|monthly, usd }` (`usd: null` removes it). Without `accountId` the limit covers the whole owner; with it, one team member. UTC periods; ISO weeks. |
| `GET`, `POST /cloud/teams`; `PUT`, `DELETE /cloud/teams/<id>/members/<accountId>`; `POST /cloud/teams/<id>/join` | members / owner, admin / the invited account | Teams and roles (owner, admin, member, viewer). `PUT` on an account that is not a member only invites it (202); it joins by accepting (`/join`). Until then the team's hosts do not admit it and its email is not shown (`GET` lists it under `invited`, and the invited account sees it under `invites`). `DELETE` removes a member or withdraws an invite. A team keeps one owner; only an owner changes owners. Invites by email are phase 4. |
| `GET`, `PUT /cloud/teams/<id>/policy` | members / `members.manage` | Cloud 4d: the team policy `{ locked, allowedModels, minAppVersion }` (`packages/contracts/src/team-policy.ts`). Answers `{ policy, token }`: `token` is the policy signed with `SIGNING_KEY` (ES256, `typ` `team-policy+jwt`, `aud` `aftermath-team-policy`, `sub` the team, 7 days). `PUT` replaces it whole and bumps `version`. A team's hosts get the same token as `policy` in every heartbeat answer and check it against `/jwks` before acting on it. |

Sleep and wake: the host reports `active` while a turn, a test or a schedule runs or a person is
using it. After `idleMinutes` without activity the 5-minute cron (`*/5 * * * *`) stops it, unless
it has a schedule due within the next 10 minutes (`nextWakeAt`). A schedule time already past keeps
nothing up: a host running it reports itself active, and one that went silent or cannot run it is
put to sleep. A sleeping host is started by the cron only for a schedule that fell due after it
went to sleep, so putting a host to sleep by hand sticks. Nothing else starts a sleeping host: listing it, reading it or a connection
attempt never does (the provider adapter must turn the provider's own start-on-traffic off). A
wake that does not report in within 10 minutes becomes `wake_failed`.

Hetzner bills every started hour of a server in full, so an idle host sleeps in the last 10 minutes
of an hour it already paid for (`server_started_at`, `CloudProvider.billedUnitS`), not at once: it
costs the same, and whoever comes back meanwhile finds it awake. Putting it to sleep by hand is
at once.

### Packages (Stripe)

A host is sold as a month: `standard` $20 (4 agents at once), `large` $35 (8), each with 200 hours the
host may be up, whatever number of agents work in them. On when both `STRIPE_SECRET_KEY` and
`CLOUD_PACKAGES` are set; otherwise hosts run free and nothing below applies. `src/cloud/packages.ts` (what
a package gives and what is left), `src/cloud/payments.ts` (buying, charging, changing),
`src/cloud/stripe.ts` (the webhook), `src/cloud/hours.ts` (counting), `migrations/0012_cloud_hours.sql`,
`migrations/0013_cloud_packages.sql`.

- One package runs one host. It is a Stripe subscription; paying for it makes its host. Whatever event
  comes, the subscription is read again at Stripe and stored (`syncPackage`); the cron does the same for
  one whose month is over and whose event never came.
- **Hours**: each started hour the host is up, from its own first report, so a wake that finds no server
  uses none; asleep uses none; an image update goes on with the same hours. The month's own hours go
  first and end with it, then the added ones, which stay until used. What is left is computed, never stored.
- **Added hours** (50 for $5, large $10) are charged to the subscription's card: by hand, or by themselves
  when an hour or less is left (on unless the owner turned it off). A month never costs more than its cap
  ($55, large $105): from there on its hours are free.
- A charge is stored before Stripe is asked and its id is the idempotency key, so a lost answer is asked
  for again and never charged twice. A card that is refused is not tried again by itself; the owner gets
  an email. One the bank wants confirmed is finished on a payment page.
- Out of hours, a host sleeps near the end of its last one, whatever it is doing, and is not woken (402
  `no_hours_left`); a schedule is skipped. One email each when under 5 hours are left, when it sleeps, and
  for a skipped schedule.
- **Larger**: the difference is charged now, hours stay, and the host gets its new server once nothing has
  happened on it for 5 minutes. **Smaller** and **cancel** take effect when the month ends. Removing a host
  cancels its package; the paid time can still run a new one.
- A renewal the card refuses: 3 days of grace while Stripe tries again. A refund takes back its share of
  added hours; a dispute takes them back, or holds the package back when it is about a month, until it is won.
- 30 days after its package ended a sleeping host is **removed with its files and backups**
  (`src/cloud/unpaid.ts`, `migrations/0015_cloud_unpaid.sql`). Emails a week and a day before say so; without
  both sent nothing is deleted, so a deployment without email never deletes. A new package ends the count.
- With `STRIPE_TAX` a charge outside Stripe's page would carry no tax, so hours are not added by themselves
  and those added by hand are paid on its page.

| Path | Who | What |
| --- | --- | --- |
| `GET /cloud/billing?teamId=` | view | The packages sold and the owner's: hours left, renewal, card, a payment being made, `canPay`. |
| `POST /cloud/billing/buy` | billing | `{ teamId?, size, autoAdd?, name?, hostId? }`: the `url` of a payment page and the `purchase` to find the package by. `hostId`: a host whose package ended. |
| `POST /cloud/billing/hours` | billing | `{ packageId, hours }`, one of the package's `adds`: `outcome` is `paid`, `pending`, `action` (finish at `paying.url`) or `declined`. |
| `POST /cloud/billing/change` | billing | `{ packageId, size }`: larger answers as `hours` does. |
| `POST /cloud/billing/cancel` | billing | `{ packageId, cancel }`; false keeps it after all. |
| `POST /cloud/billing/card` | billing | `{ packageId }`: the `url` of a page to give another card. |
| `PUT /cloud/billing/auto` | billing | `{ packageId, on }`. |
| `POST /stripe/webhook` | Stripe | Signed events only. |

Set up: in Stripe, add a webhook endpoint `https://<auth host>/stripe/webhook` for
`checkout.session.completed`, `checkout.session.async_payment_succeeded`, `customer.subscription.updated`,
`customer.subscription.deleted`, `invoice.paid`, `invoice.payment_failed`, `payment_intent.succeeded`,
`charge.refunded`, `charge.dispute.created`, `charge.dispute.updated` and `charge.dispute.closed`; then
`npx wrangler secret put STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`. Vars: `STRIPE_TAX` (`managed`: Stripe
sells and handles tax, accept its terms and use an eligible `STRIPE_TAX_CODE`; `automatic`: Stripe Tax counts
it and the company files it). Not yet exercised against Stripe itself: try a purchase, added hours, a
change of package, a new card and a refused renewal with test keys before selling.

In the apps (Settings → Machines): the desktop reads `GET /cloud/hosts` (the control plane only,
at most every 15 s) and shows each cloud host's lifecycle: Asleep ("Asleep to save cost. Opening
it wakes it.") with **Wake**, Waking…, Didn't wake (with the reason) with **Try again**, and a
notice for each reached spend limit. Every dial asks the same view first
(`packages/server/src/machines/cloud-gate.ts`, the link manager's `mayDial`): a cloud host that is
not running is never dialed, by Connect, the connection check or any background link. Only Wake
(`WakeMachine` → `POST /cloud/hosts/<id>/wake`) starts it.

Agent credentials are the user's or team's own API key, stored sealed on their host; model spend
is what that key spent, as the host reports it. Aftermath does not resell usage.

Vars: `CLOUD_IMAGE` (the host image; changing it offers the update to every host),
`CLOUD_IDLE_MINUTES` (default for new hosts, 30), `CLOUD_PACKAGES`
(per size: a month in US cents, its hours, agents at once, hours added at once, their cents, the most a month
costs, `standard=2000:200:4:50:500:5500,large=3500:200:8:50:1000:10500`; unset: free; malformed: the routes that need it fail). Without a provider token the cloud routes answer
503 `cloud_not_set_up` and the cron does nothing. Migrate with `npm run migrate` (applies
`0002_cloud.sql`).

### Daily backups (R2)

`src/cloud/backups.ts`, `src/cloud/backup-script.ts`, `migrations/0014_cloud_backups.sql`. Hetzner has no
volume snapshots, so each host backs its disk up itself, with restic, into one R2 bucket.

- **When**: hourly from 15 minutes after a boot, doing nothing when the last backup is under 20 hours
  old. Kept: one a day for 7 days, one a week for 4 weeks. Left out: `node_modules` and package caches.
- **Keys**: a host never holds the bucket's key. With its control token it gets keys that work for 6
  hours and only under `hosts/<its id>/`. Backups are encrypted with a password derived from
  `BACKUP_PASSWORD_KEY` and the host's id, so whoever runs the control plane can read them.
- **Restore**: automatic, and only when the disk is gone at the provider: the next wake makes a new disk,
  fills it from the last backup and starts Aftermath on it (up to 2 hours). Without a backup the host
  says its disk is gone; it never comes up empty. To go back to the last backup on purpose: put the
  host to sleep, delete its volume in the Hetzner console, wake it. What came after the backup is lost.
- **Remove**: the host's backups are deleted with it.

| Path | Who | What |
| --- | --- | --- |
| `POST /cloud/host/backup` | the host | Its keys, repository and password, as `NAME=value` lines. 503 while not set up. |
| `POST /cloud/host/backup/done` | the host | A backup was stored (`backupAt` of the host). |
| `POST /cloud/host/backup/failed` | the host | It could not be filled from its backup after four tries: the next cron run stops its server and marks it `wake_failed`; a wake then starts over. |

Set up: make a private R2 bucket and an R2 token with Object Read & Write on that bucket only. Bind the
bucket in `wrangler.jsonc` (`"r2_buckets": [{ "binding": "BACKUPS", "bucket_name": "<name>" }]`; not
there yet, since a deploy fails while the bucket does not exist). Var: `BACKUP_BUCKET`.
Secrets: `BACKUP_ACCOUNT_ID`, `BACKUP_PARENT_KEY_ID` (the R2 token's access key id), `BACKUP_SECRET_KEY`
(its secret access key) and `BACKUP_PASSWORD_KEY` (`openssl rand -hex 32`; keep a copy: without it no backup
can be read). Until all are set, hosts run without backups. Tried on a virtual machine against a stand-in
for S3; not yet against R2 itself.

### Hetzner Cloud (the provider)

The owner chose Hetzner Cloud (2026-12-12).
Hetzner bills a stopped server in full, so **asleep means no server**: `src/cloud/hetzner.ts`.

| Resource | Name / label | Lives | Billed |
| --- | --- | --- | --- |
| Volume (40 GB, ext4 made on first boot) | `am-<host id>`, `aftermath-host=<host id>` | from creation to removal | always (per GB-month) |
| Primary IPv4 (`auto_delete: false`) | same | from creation to removal | always (about €0.50 a month) |
| Server (the size's first type in stock) on `docker-ce` or the baked snapshot | same | while awake | per started hour |
| Firewall (one per deployment: TCP 80, 443 and ping in) | `aftermath-<deployment>` | made with the first server, then kept | free |
| Snapshot images | same label | until the host is removed | per GB-month |

- **Create**: volume, address, then a server on them. Its cloud-init script mounts the volume as the
  container's home (data dir, Noise identity, secrets), writes the control token there once (first
  boot only: it is never in the container's environment), makes the server's access token once, and
  runs the Aftermath image plus Caddy for TLS (its certificates on the volume too).
- **Server types**: each size tries its types in order, cheapest first. A type that is sold out,
  retired or not sold in that location falls to the next one. A standard host may land on 8 vCPU /
  16 GB: its volume ties it to one location, and a bigger server beats one that cannot wake.
- **Reach**: only Caddy. The firewall lets in 80, 443 and ping, and the boot script turns SSH off.
- **Baked image**: `infra/cloud-host/bake-image.sh <image>` makes a Debian 13 snapshot with Docker,
  the Aftermath image and Caddy on it, so a wake downloads nothing. Set `HETZNER_OS_IMAGE` to the id
  it prints together with `CLOUD_IMAGE`. The "Release cloud host image" workflow (by hand) builds,
  smoke-tests and pushes the image to GHCR, and bakes on request.
- **Sleep**: shut the server down (bounded), delete it. The volume and address detach and stay.
- **Wake** (about a minute): a new server on the same volume and address, on the current
  `CLOUD_IMAGE`, without the control token (it is on the volume). Same host id, same Noise key,
  same address: clients see the same host.
- **Ready servers** (`CLOUD_WARM`, off by default; `src/cloud/warm.ts`): servers made ahead of time
  and never booted, so a wake or a creation skips copying the OS image to a new server.
  - **Turn it on**: `CLOUD_WARM=hel1/standard:1,hel1/large:1` (how many per region and size, at most 5
    in all) with `CLOUD_DEPLOYMENT` and `AUTH_URL` set; the next ticks make them. **Off**: remove it; the
    next tick deletes them. Malformed, above 5, or a region this deployment lacks: none.
  - **Cost**: Hetzner bills a server that is off in full, so each is billed all month, used or not: a
    CX33 €8.49, a CX43 €15.99 (June 2026, without VAT), much more when only a CPX is in stock. No IPv4 is
    billed for it. One used by a host is replaced at the next tick, up to 5 minutes later.
  - **Gain** (estimated, not measured; Hetzner documents no times): making a server from the snapshot
    takes maybe 25 to 45 s of today's minute; the address, the disk and turning a ready one on about 6 to 10 s.
    So 15 to 35 s less. The boot (10 to 15 s) and the start of Aftermath stay. Measure on staging first.
  - **Hand-over**: a ready server knows only a one-time secret (its SHA-256 is in `cloud_warm`). A host
    claims it in one UPDATE; it gets the host's labels, address (only possible while it is off) and disk, is
    turned on, and fetches the host's script from `POST /cloud/host/boot`. That deletes the row, so the
    secret works once. A new host's control token is made in that request and never stored.
  - **When it fails**: a step that fails, or takes over 15 s, deletes it and makes a new server as
    always. One that has not fetched its script after 90 s is replaced by a new server, when the
    owner's app next asks or at the next tick. One that fetched it and then died is a wake that never
    reports in (10 minutes, below).
  - The tick also replaces those made from another `HETZNER_OS_IMAGE` and those found turned on. When
    Hetzner answers `resource_limit_exceeded` to a host's server or address, ready ones are deleted to
    make room. A host's server is still deleted when it sleeps, never put back.
- **Update**: a new server on the new image (a server's boot script cannot change).
- **Remove**: servers, volume (detached first), address (unassigned first) and snapshots.
- Create, wake, sleep, update and remove answer at once (202) and do the provider's work after the
  answer (`waitUntil`): the apps' requests time out after 10 s and the work takes longer. When the
  runtime cuts that work off, the cron finishes or undoes it: a removal is tried again; a host whose
  creation never stored its volume is matched by label after 5 minutes (at once if it already
  reports in) — adopted only when a server exists (its first boot was given the control token, which the
  control plane keeps only as a hash; a volume alone could never get it again), else its leftovers
  are deleted and it is marked not
  created; a wake whose server never reports in has every server of the host deleted (by label,
  whether or not its id was stored).
- At every boot the volume is mounted from fstab (`nofail`) and Docker starts only once it is
  (`RequiresMountsFor`), so the containers never run on an empty system-disk directory. Each Docker
  start also inserts a `DOCKER-USER` rule dropping traffic to 169.254.169.254: the metadata service
  serves the first boot's script (with the control token) for the server's life, and no container
  (agents included) may read it.
- Every step looks for what an interrupted earlier attempt made (by label) before making anything,
  so retries never duplicate; a failed creation removes everything it made; a failed wake removes
  its half-made server and keeps the volume. `locked`, `conflict`, `rate_limit_exceeded` and 5xx are
  retried (4 tries, backoff). A sold-out server type (`resource_unavailable`, `placement_error`)
  falls to the next type; none left: "No server of the sizes … is available in fsn1 right now".
- A wake that never reports in within 10 minutes has its server removed by the cron (a host that
  cannot boot does not bill), and the apps offer Try again.
  A host that never reported in even once (its first boot did not finish, maybe before it wrote
  the control token to the volume) is marked not created instead: no later server could get the
  token, so it is removed and created again, not retried.
- The cron stops **servers** of this deployment (labelled `aftermath-deployment=<CLOUD_DEPLOYMENT>`)
  whose host id has no row any more, once two ticks in a row have seen the same one: a wake or
  update still running when its host was removed can land a server afterwards. It never touches a
  volume, an address or a snapshot, and without `CLOUD_DEPLOYMENT` it sweeps nothing.
- **One Hetzner project serves one deployment.** A staging Worker or `wrangler dev` gets a
  project (and token) of its own: its control plane does not know the other deployment's hosts.
- Host ids are `c-` and 16 lowercase hex digits: Hetzner label values and server names must begin
  and end with a letter or digit.
- Usage counts running hours (servers) and, while asleep, storage only: `asleepHours` and
  `storageGbHours` (volume size × asleep hours) in `GET /cloud/usage`.

| Name | Kind | What |
| --- | --- | --- |
| `HETZNER_TOKEN` | secret | A Hetzner Cloud project API token (Read & Write): `npx wrangler secret put HETZNER_TOKEN`. Set: cloud hosts are on. The project is this deployment's alone. |
| `CLOUD_DEPLOYMENT` | var | This deployment's id (`prod`, `staging`…), a label on every resource it makes. The orphan sweep acts only on servers with it; unset, nothing is swept. |
| `CLOUD_SUBSCRIPTION_SIGNIN` | var | `on`: managed hosts offer "Sign in with your Claude account" (the CLI's own login on the host). Unset or anything else: off (the default). Turn on only after Anthropic confirmed the Agent SDK use in writing. |
| `HETZNER_LOCATIONS` | var | Locations offered, the first the default. Default `hel1,fsn1,nbg1` (Helsinki is the cheapest). The US (`ash`, `hil`) sells none of the default server types: to offer it, set `HETZNER_SERVER_TYPES` and `HETZNER_SERVER_TYPES_LARGE` to types it has (`cpx31`, `cpx41`) and check the prices, about twice the EU's. |
| `HETZNER_SERVER_TYPES` | var | A standard host's types, tried in order. Default `cx33,cx43,cpx32,cpx42` (x86; the CX types are EU only and often sold out). |
| `HETZNER_SERVER_TYPES_LARGE` | var | A large host's. Default `cx43,cpx42` (8 vCPU / 16 GB). |
| `CLOUD_WARM` | var | Servers kept ready for quicker wakes, e.g. `hel1/standard:1`. Each is billed all month. Unset: none. See "Ready servers" above. |
| `HETZNER_OS_IMAGE` | var | The servers' OS image. Default `docker-ce` (Ubuntu with Docker); better the id of a baked snapshot (above). |
| `CLOUD_HOST_DOMAIN` | var | Hosts are named `<ip with dashes>.<domain>` (e.g. `sslip.io`, which resolves that name to the IP, or your own wildcard DNS) and Caddy gets a public certificate the apps verify. Default `sslip.io`. A bare IP would get only Caddy's own certificate, which the apps' TLS refuses, so hosts are always named. |
| `CLOUD_OWN_DOMAIN` | var | Our own domain for hosts (e.g. `hosts.getaftermath.co`): each host's first name. `CLOUD_HOST_DOMAIN`'s stays its second: Caddy answers on both, the directory lists both, and the apps try them in turn. So a host is still reached when its record could not be made (a free zone holds 200 records, 1,000 when made before September 2024) or its certificate is not to be had yet (Let's Encrypt gives a domain 50 new ones a week: ask for more before many hosts are sold). The record goes before the host's address does. |
| `CLOUD_DNS_ZONE_ID`, `CLOUD_DNS_TOKEN` | secret | That domain's zone at Cloudflare, and an API token for it: Zone > DNS > Edit, that zone only (`sh scripts/set-staging-dns-token.sh` for the test deployment). Without all three, hosts have only `CLOUD_HOST_DOMAIN`'s name; once hosts have records, keep them set, or removed hosts leave theirs behind. |
| `CLOUD_IMAGE` | var | The Aftermath host image, pullable from the servers (a public registry or one the OS image is logged in to). |

**Opening the cloud on the live Worker**: put the vars above, `CLOUD_PACKAGES`, `BACKUP_BUCKET` and the
`BACKUPS` binding in `wrangler.jsonc`, deploy, then run `sh scripts/set-live-cloud-secrets.sh`. It stops
while one of them is missing, tries each key, and stores `HETZNER_TOKEN` last, which opens the cloud.

**Tried on the real API** (2026-12-26, `src/cloud/hetzner.ts` in hel1, with a stand-in image): create 48 s,
sleep 19 s, wake 47 s and update 74 s, with the same address after each, then removal, which left
nothing behind. `cx43` was refused as `resource_unavailable` and the next type taken; `cx33` was sold although
`/server_types` said it was not available, so types are tried, never looked up. Not tried: Aftermath's own
image reporting in from such a server.

**Exercising the real API by hand** (the unit tests use a fake Hetzner API, `test/fake-hetzner.ts`;
neither they nor the card runs create real resources). Use a separate Hetzner project; each step
creates billed resources until the last one removes them.

```sh
export HCLOUD=https://api.hetzner.cloud/v1 HETZNER_TOKEN=<a token of a throwaway project>
# 1. Is a 4 vCPU / 8 GB type orderable in hel1 now?
curl -s -H "Authorization: Bearer $HETZNER_TOKEN" "$HCLOUD/server_types?name=cpx32" | jq '.server_types[0].prices[].location'
# 2. Deploy the Worker with the token and the image, then create a host from a signed-in app
#    (Settings → Machines) or with an access token:
npx wrangler secret put HETZNER_TOKEN
curl -s -X POST -H "Authorization: Bearer <access token>" -H 'content-type: application/json' \
  -d '{"name":"smoke"}' https://<auth host>/cloud/hosts | jq .host
# 3. Watch it: a volume, a primary IP and a server labelled with the host id.
curl -s -H "Authorization: Bearer $HETZNER_TOKEN" "$HCLOUD/servers?label_selector=aftermath-host" | jq '.servers[] | {id, status, server_type: .server_type.name}'
# 4. Within a few minutes the host's heartbeat makes it "running"; then sleep, check the server is
#    gone and the volume kept, wake (about a minute), and remove it.
curl -s -X POST -H "Authorization: Bearer <access token>" https://<auth host>/cloud/hosts/<id>/sleep | jq .host.state
curl -s -H "Authorization: Bearer $HETZNER_TOKEN" "$HCLOUD/volumes?label_selector=aftermath-host" | jq '.volumes[] | {id, server}'
curl -s -X POST -H "Authorization: Bearer <access token>" https://<auth host>/cloud/hosts/<id>/wake | jq .host.state
curl -s -X DELETE -H "Authorization: Bearer <access token>" https://<auth host>/cloud/hosts/<id> -o /dev/null -w '%{http_code}\n'
# 5. Nothing is left (all three lists empty):
for k in servers volumes primary_ips; do curl -s -H "Authorization: Bearer $HETZNER_TOKEN" "$HCLOUD/$k?label_selector=aftermath-host" | jq ".$k | length"; done
```

Not yet exercised against the real API: no Hetzner token was available to the card that built it.
Record the date and the outcome here when it has been.

## Tests

From the repository root: `node_modules/.bin/vp test run infra/auth-worker`. They run the real
routes and the real migrations on an in-memory SQLite database behind D1's API, with fake Google,
Apple, email and rate-limit bindings and a fake cloud provider (`test/fake-cloud.ts`). Typecheck:
`node_modules/typescript/bin/tsc -p infra/auth-worker/tsconfig.json`.
