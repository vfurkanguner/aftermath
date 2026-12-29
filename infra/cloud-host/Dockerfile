# syntax=docker/dockerfile:1.7
#
# Cloud 1: the Aftermath server, headless, on Linux. Build from the repository root:
#
#   docker build -f infra/cloud-host/Dockerfile -t aftermath-host .
#
# See infra/cloud-host/README.md for running it (volume, token, seccomp, health).

ARG NODE_IMAGE=node:24-trixie
ARG NODE_SLIM_IMAGE=node:24-trixie-slim

# ------------------------------------------------------------------------------------------------
# build: the workspace install, the server bundle, a production node_modules with node-pty built
# ------------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS build
ARG PNPM_VERSION=12.6.0
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1 \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    CI=1
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ git bubblewrap procps \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g "pnpm@${PNPM_VERSION}"
WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @aftermath/server build
# The server's runtime dependencies only (RUNTIME_EXTERNALS and their peers), from the lockfile.
RUN pnpm --filter @aftermath/server deploy --prod --legacy /out \
 && rm -rf /out/src /out/dist \
 && cp -r packages/server/dist /out/dist
# node-pty ships no Linux prebuild: build it for this Node (and mirror the built addon into
# /src/node_modules so smoke.sh's build-stage unit tests like card-agent.test.ts can load it).
RUN out_pty="$(dirname "$(cd /out && node -p "require.resolve('node-pty/package.json')")")" \
 && cd "$out_pty" \
 && node /usr/local/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js rebuild \
 && src_pty="$(dirname "$(cd /src/packages/server && node -p "require.resolve('node-pty/package.json')")")" \
 && cp -r "$out_pty/build" "$src_pty/build"
# The Claude Code CLI the agent SDK runs: its Linux platform package (pinned with the SDK), linked
# as `claude` so the owner can sign it in on the host. Aftermath itself never reads its credentials.
RUN cli="$(find /out/node_modules/.pnpm -path '*claude-agent-sdk-linux-*/claude' -type f ! -path '*musl*' | head -n1)" \
 && test -n "$cli" \
 && ln -s "${cli#/out/}" /out/claude
# smoke.sh runs the Linux unit tests in this stage as an unprivileged user (uid 1000), and Vite
# writes its bundled config (`.vite-temp`) and Vitest its cache (`.vite`) under the root-owned
# node_modules: both open to that user (sticky, as /tmp). Nothing of it reaches the runtime image.
RUN for d in packages/server/node_modules/.vite-temp packages/server/node_modules/.vite packages/server/node_modules/.vitest-cache node_modules/.vite-temp node_modules/.vite node_modules/.vitest-cache; do \
      mkdir -p "$d" && chmod 1777 "$d"; \
    done

# ------------------------------------------------------------------------------------------------
# runtime
# ------------------------------------------------------------------------------------------------
FROM ${NODE_SLIM_IMAGE} AS runtime
# The repository's own Playwright (root package.json), so its e2e finds this browser.
ARG PLAYWRIGHT_VERSION=1.65.1
# git ≥ 2.46 (worktrees; trixie ships 2.47), bubblewrap (the suite sandbox, and the agent's Bash
# sandbox), socat (the agent sandbox's network proxy), procps (`ps`, the process-tree guards),
# tini (PID 1: reaps the agents' orphans, forwards SIGTERM).
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      git bubblewrap socat procps tini ca-certificates openssh-client ripgrep curl \
 && rm -rf /var/lib/apt/lists/*
# GitHub's CLI, from GitHub's own packages (Debian's is years behind): private repositories, pushes and pull requests,
# once the owner connects GitHub. The keyring's sum: cli/cli docs/install_linux.md.
RUN mkdir -p -m 755 /etc/apt/keyrings \
 && curl -fsSL -o /etc/apt/keyrings/githubcli.gpg https://cli.github.com/packages/githubcli-archive-keyring.gpg \
 && echo "6084d5d7bd8e288441e0e94fc6275570895da18e6751f70f057485dc2d1a811b  /etc/apt/keyrings/githubcli.gpg" | sha256sum -c - \
 && chmod 644 /etc/apt/keyrings/githubcli.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends gh \
 && rm -rf /var/lib/apt/lists/*
# Chromium headless shell, its system libraries and fonts: the agents' browser tools, PDFs and pictures
# of pages (`headless-shell/`), and the projects' own e2e runs.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npx --yes "playwright@${PLAYWRIGHT_VERSION}" install --with-deps chromium \
 && rm -rf /root/.npm /var/lib/apt/lists/*
# AFT-638: pnpm on runtime PATH for pnpm-based projects (Rovenue/broworks monorepos).
ARG PNPM_VERSION=12.6.0
RUN npm install -g "pnpm@${PNPM_VERSION}" && rm -rf /root/.npm

# One unprivileged user; its home is the data volume (projects, the CLI's config, Aftermath's data).
ARG UID=1000
RUN userdel -r node 2>/dev/null || true \
 && useradd --uid "${UID}" --create-home --home-dir /home/aftermath --shell /bin/bash aftermath
COPY --from=build --chown=root:root /out /opt/aftermath
RUN ln -s /opt/aftermath/claude /usr/local/bin/claude

USER aftermath
WORKDIR /home/aftermath
# `~/.local/bin` last: the agents' own CLIs the owner installs by signing in (Codex, Antigravity).
ENV HOME=/home/aftermath \
    PATH=$PATH:/home/aftermath/.local/bin \
    AFTERMATH_DATA_DIR=/home/aftermath/.aftermath \
    AFTERMATH_PORT=4780 \
    NODE_ENV=production
VOLUME ["/home/aftermath"]
# Loopback only (Cloud 1): nothing outside the container reaches the server until Cloud 2's
# admission. Reach it through `docker exec`, or `--network host` and an SSH tunnel.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${AFTERMATH_PORT}/healthz" >/dev/null || exit 1
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "/opt/aftermath/dist/headless.js"]
