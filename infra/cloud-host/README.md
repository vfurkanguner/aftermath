# Cloud host: the Aftermath server, headless, on Linux

Phase 1 of Aftermath Cloud. One image holds the
server (`packages/server/dist/headless.js`), git, the Claude Code CLI the agent SDK runs, bubblewrap,
and Playwright's Chromium for e2e. No Electron, no screen. A public endpoint and admission come in
Cloud 2; until then the server listens on the container's loopback only.

## Build

```sh
docker build -f infra/cloud-host/Dockerfile -t aftermath-host .
```

Run that from the repository root. The image is Debian trixie with Node 24. It ships git 2.47,
because worktrees need git 2.46 or later.

## Own server: the `aftermath` CLI

On your own server (a VPS, a Mac mini, a Linux box) one small command installs, pairs, checks,
updates and repairs Aftermath; no Docker commands by hand. Managed cloud hosts (Cloud 3) don't
need it: Aftermath runs those itself.

```sh
curl -fsSL https://raw.githubusercontent.com/vfurkanguner/aftermath/main/infra/cloud-host/install.sh | sh
aftermath service install --direct-port 8443 --public box.example.com --auth-url https://auth.example.com
aftermath pair
```

`install.sh` needs Node 22 or later, curl and tar. It reads the channel's manifest
(`<release url>/server-<channel>/latest.json`), checks the tarball's SHA-256, unpacks it into
`~/.local/share/aftermath-cli/versions/<version>`, points `current` at it and puts an `aftermath`
wrapper in `~/.local/bin`. It runs nothing as root and starts nothing. `AFTERMATH_CHANNEL`,
`AFTERMATH_RELEASE_URL`, `AFTERMATH_INSTALL_ROOT` and `AFTERMATH_BIN_DIR` change its defaults. A
release is made by `sh infra/cloud-host/package-release.sh <version> [channel]`: Linux x64 and
arm64 from the Docker build stage, and, run on a Mac, darwin for that Mac's CPU (built natively).
A channel whose manifest has no asset for this machine (a Mac, before a darwin release is
published) makes `install.sh` stop and say so. `PLATFORMS="linux darwin"` picks what is packed.

To manage a **system** unit, give sudo the wrapper's full path: sudo resets `PATH` on most distros,
so a bare `sudo aftermath …` is "command not found". With the default install that is
`sudo ~/.local/bin/aftermath service install --system --user NAME`. Its settings live in
`/etc/aftermath/server.json` (0644, no secret), which every later command reads when you have no
settings file of your own. The token is NAME's alone (0600), so run `pair`, `status` and `doctor` as
that user, again by full path: `sudo -u NAME /home/<you>/.local/bin/aftermath pair`. NAME has no
wrapper of its own, so it needs read access to the install root (`~/.local/share/aftermath-cli`)
and to the wrapper. Installing it system-wide instead puts both where every user, and sudo, finds
them by name: `curl -fsSL <install.sh url> | sudo env AFTERMATH_INSTALL_ROOT=/opt/aftermath-cli
AFTERMATH_BIN_DIR=/usr/local/bin sh`.
`service status|restart|uninstall` and `update` run with sudo.

| Command | What it does |
| --- | --- |
| `aftermath serve` | The headless server (`dist/headless.js`) in the foreground, with the env the Docker entry gets. The first run makes the data dir, the secrets folder (0700) and a random access token (0600). It refuses what the entry refuses (below) before starting. |
| `aftermath service install` | A background service that runs `aftermath serve`: a systemd user unit on Linux (`--system --user NAME` for a system unit, with sudo), a launchd agent on macOS, or with `--docker` a container of this image (`--image`, default `aftermath-host`; volume `aftermath-home`; the token is made inside the volume). The settings are saved to `~/.config/aftermath/server.json` (no secret in it). |
| `aftermath service status\|restart\|uninstall` | Running or stopped, version, health (`/healthz`), port, paired. Uninstall keeps the data (and the Docker volume). |
| `aftermath pair [--new]` | The running server's current pair link, one-time claim code and a terminal QR code, read from the server (never its logs). `--new` makes a new code; the old one stops working. Needs the direct endpoint. |
| `aftermath status [--json]` | How clients reach it (loopback, direct endpoint host:port, TLS on/off, proxy), the paired account, whether the Claude Code CLI is signed in (its `auth status` exit code only; its credential files are never read) and free disk. |
| `aftermath update [--channel NAME] [--yes]` | A new CLI and server from the channel, checked by SHA-256, then the service restarts (the old version stays in `versions/`). Docker: pulls the image (a registry image gets the channel as its tag) and recreates the container. The Mac app's release update is never involved. |
| `aftermath doctor [--fix]` | git ≥ 2.46, bubblewrap (Linux), the Claude Code CLI, the secrets folder's permissions, the database size and free disk. `--fix` tightens loose secrets permissions and VACUUMs the database while the server is stopped. |

Settings flags (`serve` and `service install`): `--data-dir`, `--port`, `--auth-url`,
`--direct-port`, `--public host[:port]`, `--tls-cert`/`--tls-key`, `--trust-proxy`; they map to the
variables below. For a Docker service, TLS paths are paths inside the container (put them on the
volume).

Security: no secret is ever on a command line (`--token` is refused), in the settings file or in the
CLI's output; the token stays in `<data dir>/secrets/token` (0600, folder 0700). The CLI talks only
to `127.0.0.1` with the token as an `Authorization: Bearer` header, on the token-guarded routes
`GET /cli/status`, `GET /cli/pair` and `POST /cli/pair` (`packages/server/src/cli/`).

## Run with Docker by hand

```sh
docker volume create aftermath-home
# Put the access token on the volume (0600): never on the command line or in `docker inspect`.
docker run --rm -v aftermath-home:/home/aftermath --entrypoint sh aftermath-host -c \
  'umask 077 && mkdir -p "$AFTERMATH_DATA_DIR/secrets" && node -e "process.stdout.write(require(\"crypto\").randomBytes(32).toString(\"hex\"))" > "$AFTERMATH_DATA_DIR/secrets/token"'
docker run -d --name aftermath \
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined \
  --security-opt systempaths=unconfined \
  -v aftermath-home:/home/aftermath aftermath-host
```

The volume is the `aftermath` user's home (`/home/aftermath`). It holds:

| Path | What |
| --- | --- |
| `~/.aftermath/` | Aftermath's data dir (`AFTERMATH_DATA_DIR`): database, attachments, reports |
| `~/.aftermath/secrets/` (0700) | the secrets the Mac keeps in its Keychain: `token`, `data-key`, `account-token`, `mcp-secrets.json` (each 0600) |
| `~/.claude/` | the Claude Code CLI's config and its login |
| anything else | your projects (clone them here) |

### Settings (environment)

| Variable | Default | |
| --- | --- | --- |
| `AFTERMATH_DATA_DIR` | `/home/aftermath/.aftermath` | required by the entry; absolute |
| `AFTERMATH_SECRETS_DIR` | `<data dir>/secrets` | absolute |
| `AFTERMATH_PORT` | `4780` | loopback port |
| `AFTERMATH_TOKEN` | — | the access token; wins over `secrets/token`. Prefer the file: an env value can be seen in `docker inspect` |
| `AFTERMATH_AUTH_URL` | — | the auth Worker, for account sign-in |

The server will not start, exiting 1 with one `{"type":"failed",…}` line on stdout, when:

- there is no data dir;
- there is no access token, or the token is shorter than 32 characters;
- the secrets folder or a secret file can be read by the group or others, is a symlink, or belongs
  to another user.

The data key is created on the first boot of a volume. Logs go to stderr and never contain a
secret.

### Health

`GET http://127.0.0.1:4780/healthz` needs no token. It answers `200 {"status":"ready"}` once the
boot is done and `503 {"status":"starting"}` before that. It says nothing else. The image's
`HEALTHCHECK` uses it. Every other route still needs the token.

### Reaching it: the direct endpoint (Cloud 2)

Set a public port and the address clients dial; the server then serves one endpoint that answers
nothing but a WebSocket on `/noise` carrying the Noise IK handshake (no status page, no banner).
Its LAN listener stays on loopback and it is not advertised.

| Variable | Default | |
| --- | --- | --- |
| `AFTERMATH_DIRECT_PORT` | — | the endpoint's port (all interfaces); unset: no endpoint |
| `AFTERMATH_DIRECT_PUBLIC` | — | required with the port: `host[:port]` clients dial (443 when omitted) |
| `AFTERMATH_MACHINE_KIND` | `server` | `server` (an own server, claimed by its pair link) or `cloud` (a managed host, Cloud 3) |
| `AFTERMATH_DIRECT_TLS_CERT`, `AFTERMATH_DIRECT_TLS_KEY` | — | absolute PEM paths: the endpoint terminates TLS itself. Without them put a TLS proxy (Caddy, a cloud load balancer) in front: clients always dial `wss://` |
| `AFTERMATH_DIRECT_TRUST_PROXY` | — | `1` behind such a proxy: the per-IP limits read `X-Forwarded-For` |

```sh
docker run -d --name aftermath -p 443:8443 -v aftermath-data:/home/aftermath \
  -e AFTERMATH_DIRECT_PORT=8443 -e AFTERMATH_DIRECT_PUBLIC=box.example.com \
  -e AFTERMATH_DIRECT_TLS_CERT=/home/aftermath/tls/cert.pem -e AFTERMATH_DIRECT_TLS_KEY=/home/aftermath/tls/key.pem \
  -e AFTERMATH_AUTH_URL=https://auth.example.com aftermath-host
docker logs aftermath 2>&1 | grep -A1 "direct endpoint up"
```

An own server never signs in. At start it prints a pair link
(`aftermath://server?h=…&k=…&a=…&c=…`) and a one-time claim code (30 minutes; restart for a new
one). On a Mac signed in to your account: Machines → Add a machine → Own server, paste the link.
That Mac's account token plus the code binds the server to the account; your other Macs and phones
are then admitted by their account alone. Admission always needs a host admission token
from the auth Worker (`POST /host-token`: its audience is this host alone and it is bound to the
connecting device's key, so a host that receives one cannot replay it elsewhere; deploy the Worker
with that route first). `AFTERMATH_AUTH_URL` must be set. Per IP at most 30 new connections a
minute and 16 open. When the server is signed in to the account, its directory row names
`wss://<AFTERMATH_DIRECT_PUBLIC>/noise?kind=<kind>`, so the account's Macs list it and connect.

Without the endpoint: `docker exec -it aftermath bash`, or `--network host` and an SSH tunnel
(`ssh -L 4780:127.0.0.1:4780 <vm>`).

## Agent credentials

Choose in the host's window: **Settings › Agent account**. Two ways, both the owner's own:

- **Use an API key**: an Anthropic API key, or Amazon Bedrock (region, access key, secret, optional
  session token) or Google Vertex AI (project, region, service account JSON) credentials. The key
  is sealed with the host's data key in its database (`agent_credential`); it is never sent back to
  a client, never sent to the auth Worker and never logged. Every agent turn on the host gets it as
  the provider's env variables (`ANTHROPIC_API_KEY`; `CLAUDE_CODE_USE_BEDROCK` + `AWS_*`;
  `CLAUDE_CODE_USE_VERTEX` + `CLOUD_ML_REGION`, `ANTHROPIC_VERTEX_PROJECT_ID` and
  `GOOGLE_APPLICATION_CREDENTIALS`, a 0600 file under the data dir, which no sandboxed command
  reads; written once when the key is set, removed when the method is no longer the API key). With
  it the CLI also gets `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`: the CLI authenticates with the key, but
  no command, hook or stdio MCP server an agent starts inherits it, so a member's turn or a card's
  repo code cannot print the owner's key. The key goes to turns on the host's default agent account
  only (an account added in Settings › Accounts keeps its own login), and a project with its own
  `ANTHROPIC_API_KEY` secret gets none of it (its own key wins for that project, whatever the host
  provider). **Test** spends no tokens: an Anthropic key against the Models API; Bedrock keys
  against AWS STS `GetCallerIdentity` (SigV4-signed); a Vertex service account by exchanging its
  signed assertion for a token at Google's OAuth endpoint (always `oauth2.googleapis.com`, never the
  file's `token_uri`). Those two prove the credentials, not the account's model access, which the
  provider checks on the first turn.
- **Sign in with your Claude account**: opens a terminal on the host running the official Claude
  Code CLI's own `claude auth login` (Anthropic's flow and pages) for the host's default agent
  account. Aftermath shows that terminal and the CLI's `auth status` (signed in / not); it never
  reads the CLI's credential files. By hand, the same: `docker exec -it aftermath claude`, then
  `/login`. The CLI keeps its login in `~/.claude/.credentials.json`.

On Linux the sandbox denies every sandboxed agent command and test suite from reading that file,
`~/.git-credentials` and `~/.config/git/credentials`. These are the files macOS keeps in the
Keychain. The rest of the read-deny list (`~/.ssh`, `~/.aws`, account config dirs, the data dir
and its secrets) is the same as on macOS.

On a **managed** cloud host (Cloud 3) the Claude account sign-in is behind the control plane's
switch, `CLOUD_SUBSCRIPTION_SIGNIN = "on"` on the auth Worker, **off by default**: off, Settings
says it is not offered yet, the method cannot be chosen and the sign-in terminal is refused; use
an API key. Turned off after a sign-in, it also holds every default-account turn that has no API
key in its env (the CLI's login stays, so the turn would run on the owner's subscription): the turn
ends with the fix instead. A project with its own `ANTHROPIC_API_KEY` secret is not held: the
owner's turns there run on that key (a grantee's turn gets no secrets, so it is held). It is turned on only once Anthropic has confirmed the use in writing. Own servers always offer
both. The Machines list shows each reached host's method, or **Agent sign-in needed** with the fix.

## Control plane (managed hosts, Cloud 3)

A managed host gets its control token from the control plane. At Hetzner, the first boot of a
host writes it to `<secrets>/control-token` on the data volume (0600, the container's user), and a
server made at a later wake reads it there; `AFTERMATH_CONTROL_TOKEN` in the environment also works
and wins. The entry takes it out of the environment at once (nothing it starts inherits it) and, with
`AFTERMATH_AUTH_URL` set, reports to `POST /cloud/host/heartbeat` about once a minute: whether a
turn or card run is running here or a person is using it (a remote call is live, e.g. an
open window's watch streams, or one ended in the last 5 minutes), and the next scheduled task's
time. The control plane puts the
host to sleep after its idle minutes and wakes it for that schedule. Health only: no code, chats
or keys. Without the token (a Mac, an own server) nothing is reported.
`packages/server/src/cloud-host/`.

Spend and limits: each turn's own cost (as the agent reports it, billed to the user's own key) is
reported with the next heartbeat, per model, for the member who started the turn (a remote,
admitted account) or else the host's owner (the host's schedules and board runs). A report is
resent with the same `seq` until acknowledged, so it counts once. The answer lists the spend limits
reached; a new turn (chat or card run) that one covers does not start: it ends at once with the
notice, e.g. "Your spend limit for today's runs is reached ($10.00 of $10.00). New runs start
again at 2026-12-13 00:00 UTC." Turns already running finish. Spend made before the first answer
waits until the host's owner is known.

## Project environments

Each project on the host can have an environment (RPCs `GetEnvironment`, `SetEnvironment`,
`RunSetup`; the owner's only, from the host or a signed-in device of theirs). It is stored in the
host's database (`project_environments`, migration 0067) and has four parts:

- **Setup script**: shell text. **Run setup** runs it with `/bin/sh -c` in the project's
  directory, with the owner's env plus the parts below. It is not sandboxed, like the owner's own
  terminal. A run is killed after 30 minutes, and one project runs one setup at a time. The last
  result is kept: exit code, finish time, duration, and the last 4 KB of output with secret values
  masked.
- **Pinned runtimes**, such as `{"node":"22","python":"3.12"}`. They are stored and handed to the
  setup script as `AFTERMATH_RUNTIME_NODE=22` and so on. Aftermath writes no `.tool-versions`. A
  script that uses mise or asdf installs them itself, for example
  `mise use node@$AFTERMATH_RUNTIME_NODE`. Agents do not get them, because no `AFTERMATH_*` variable
  reaches an agent.
- **Vars**: plain env variables.
- **Secrets**: env variables sealed with the host's data key (AES-256-GCM, `auth/sealed.ts`)
  before they are written. No RPC returns a value, only names and when each was set. Values are
  never logged, and never leave the host: the auth Worker never sees them. A host without a data
  key refuses to store secrets.

Every agent turn in the project gets the vars and secrets: owner chats, card runs and scheduled
chats. A grantee's turn gets the vars only. They are added after the sandbox's env allowlist
(`agentEnvAllow`), as `TurnContext.projectEnv`. A name the owner set explicitly reaches the agent
without being listed there.

Names must match `[A-Za-z_][A-Za-z0-9_]*`. These names are refused:

- `PATH`, `HOME`, `USER`, `SHELL` and `AFTERMATH_*`;
- every credential or routing name the agent's env is stripped of: `CLAUDE_*`, `ANTHROPIC_*`,
  `AWS_*`, `GOOGLE_*`, `NODE_*`, `BUN_*` and the trust-store overrides.

The adapter refuses to start an agent with a stripped name in its env, so a project that set one
would never run. The exception is `ANTHROPIC_API_KEY`: set as a secret, it is the project's BYOK key
and the agent uses it in place of the account's login. It is refused as a plain variable
(plain variables reach a remote grantee's turns; the owner's key must not), and a grantee's turn
never gets it. Runtime tool names must match
`[a-z0-9_-]{1,32}`, and versions must match `[A-Za-z0-9._+-]{1,32}`.

## Sandbox

On macOS, sandboxed card runs use seatbelt. On Linux they use bubblewrap, with the same policy:

- the worktree, the temp dir and the caches are writable;
- the config dirs (`.claude`, rule files, account dirs, the data dir) are read-only;
- the credential locations are unreadable;
- `/run` is emptied;
- the suite gets its own PID, IPC and UTS namespaces;
- the network stays open.

The agent's own Bash sandbox is Claude Code's, which also uses bubblewrap on Linux.

bubblewrap needs unprivileged user namespaces. Docker's default seccomp profile refuses them, and
so does AppArmor on Ubuntu 23.10 and later. That is why the run line uses
`seccomp=unconfined` and `apparmor=unconfined`. On an Ubuntu VM, also set
`sysctl kernel.apparmor_restrict_unprivileged_userns=0`.

bubblewrap also mounts its own `/proc`. The kernel refuses a new procfs while parts of the
container's `/proc` are covered, and Docker masks some by default (`/proc/kcore`, `/proc/keys`, …).
That is why the run line also has `systempaths=unconfined`. Without it every sandboxed suite fails
with "bwrap: Can't mount proc on /proc: Operation not permitted".

The VM is the isolation boundary: one per user or team. The container is packaging, not a
security wall. At boot the server logs `sandbox: bubblewrap ready`, or says why it cannot run.
A sandboxed run on a host without bubblewrap fails; it never runs unsandboxed.

Sandboxed e2e on Linux may use Chromium or WebKit. On macOS only WebKit is allowed (ruling
K-R13).

## Not on Linux

- **Not present:** keep-awake (a server does not sleep), desktop notifications, the browser pane
  (agents get the same tools on a headless Chromium of the host's own: `packages/server/src/headless-shell/`),
  the Mac app's release update (image updates are Cloud 3), and iOS simulators (the device panel lists none).
- **Not started:** Bonjour, until remote access is turned on (Cloud 2).

There is no telemetry. The server sends nothing anywhere except what you configure: the auth
Worker and your git remotes.

## Smoke test

```sh
sh infra/cloud-host/smoke.sh
```

The script:

1. Builds the image.
2. Runs the Linux unit tests in the build stage, including the real-bubblewrap policy tests, which
   skip on macOS.
3. Boots the server on a fresh volume.
4. Waits for `/healthz`, then checks that bubblewrap, `claude` and `git` work.
5. The `aftermath` CLI on a fresh volume: packs the image's server as a release, installs it with
   `install.sh` (`file://`), then `serve` (direct endpoint on), `status`, `pair` (an offer and a pair
   link), `doctor`, the token files' modes, and that the token is in no process argument or log.

### A card's Test stage on the host

1. Clone a project under `/home/aftermath`.
2. Add it in Aftermath.
3. Give it an e2e target that uses Chromium.
4. Move a card to Test.

The suite runs under bubblewrap. Its report shows on the card like on the Mac.
