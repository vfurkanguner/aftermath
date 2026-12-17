# syntax=docker/dockerfile:1.7
#
# AFT-546: the standalone relay (the same protocol and room logic as the auth Worker's Durable
# Object), for our own server. Build from the repository root:
#
#   docker build -f infra/relay/Dockerfile -t aftermath-relay .
#   docker run -p 8787:8787 -e RELAY_ISSUER=https://auth.getaftermath.co aftermath-relay
#
# Plain HTTP inside: terminate TLS in front (Caddy, as on the cloud hosts). Point the Worker's
# RELAY_URL var at the public wss origin and every app picks it up from the directory.
# See infra/relay/README.md.

ARG NODE_SLIM_IMAGE=node:24-trixie-slim

FROM ${NODE_SLIM_IMAGE}
ENV NODE_ENV=production \
    RELAY_PORT=8787
WORKDIR /relay
# The relay needs `ws` alone; Node 24 runs the TypeScript sources directly (type stripping).
COPY packages/relay/package.json ./package.json
RUN npm install --omit=dev --no-audit --no-fund --no-package-lock ws@8.23.1 \
 && npm cache clean --force
COPY packages/relay/src ./src
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1:'+process.env.RELAY_PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/main.ts"]
