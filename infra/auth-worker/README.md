# Aftermath auth Worker

A small OpenID Connect provider for Aftermath's own apps (spec:
`docs/superpowers/specs/2026-12-11-account-sign-in-design.md`, "The Worker"). It signs people in
with Google, Sign in with Apple or an email link, gives the apps their own tokens, and keeps the
account's list of Macs. Provider secrets live only here, as Worker secrets, never in an app.

It is not cloud hosting: projects, chats, code and phone↔Mac traffic never reach it. It stores
accounts, identities, refresh tokens (hashed), email links (hashed) and the Mac directory, nothing
else. Observability is off and the code never logs.

## Endpoints

| Path | What |
| --- | --- |
| `GET /.well-known/openid-configuration` | Discovery (issuer = this Worker's origin). |
| `GET /jwks` | Public signing keys (current, and the previous one during a rotation). |
| `GET /authorize` | Authorization code + PKCE S256. One page: Continue with Apple · Continue with Google · Email me a link (each only when set up). `provider=apple\|google\|email` skips the page. |
| `POST /token` | `authorization_code` (with `code_verifier`), `refresh_token` (rotated on every use), and `urn:aftermath:params:oauth:grant-type:apple-id-token` (iOS native Sign in with Apple). |
| `POST /revoke` | RFC 7009: revokes a refresh token and every token rotated from the same sign-in. |
| `GET /userinfo` | `sub`, `email`, `email_verified` for an access token. |
| `GET /callback/google`, `POST /callback/apple` | Provider return URLs. |
| `GET /email`, `POST /email/start`, `GET`/`POST /email/verify` | Email links (only with `EMAIL_ENABLED=1`). |
| `GET /directory/macs` | The account's Macs refreshed in the last 30 days. Bearer access token. |
| `PUT /directory/macs/<hostId>` | `{ "name", "noisePub", "routes": [...] }`. A host id belongs to the account that first wrote it; another account gets 403 until the row has gone 30 days unrefreshed. |
| `DELETE /directory/macs/<hostId>` | Removes the account's own row (404 otherwise). |

### Clients

Public clients only: no client secret, PKCE S256 required, `state` required.

- `aftermath-desktop`: redirect `http://127.0.0.1:<port>/<path>` or `http://localhost:<port>/<path>`
  (RFC 8252 loopback, any port, explicit port, no fragment).
- `aftermath-ios`: redirect exactly `aftermath://auth/callback`.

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

Run everything from this folder. Nothing here deploys by itself.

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
7. Build Aftermath with `AFTERMATH_AUTH_URL=https://<worker host>`.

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

Bindings (in `wrangler.jsonc`): `DB` (D1), `EMAIL` (`send_email`), `EMAIL_IP_LIMITER` and
`TOKEN_LIMITER` (Workers Rate Limiting).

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
button; only that press uses the link (mail scanners that fetch links do not burn it).

## Rate limits

- Email links: 3 per address per 10 minutes (counted in `email_links`), and `EMAIL_IP_LIMITER`
  (5 per minute per client IP).
- `/token` and `/revoke`: `TOKEN_LIMITER` (60 per minute per client IP).

Client IPs only go to the rate limiter; they are never stored. Tune the limits in `wrangler.jsonc`.

## Cleanup

A daily cron (`triggers.crons`) deletes ended email links and refresh tokens, and Macs not refreshed
for 30 days. Accounts and identities stay.

## Tests

From the repository root: `node_modules/.bin/vp test run infra/auth-worker`. They run the real
routes and the real migration on an in-memory SQLite database behind D1's API, with fake Google,
Apple, email and rate-limit bindings. Typecheck: `node_modules/typescript/bin/tsc -p infra/auth-worker/tsconfig.json`.
