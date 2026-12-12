# syntax=docker/dockerfile:1
#
# The Things relay as a container for the Mac (DECISIONS.md D-016).
# Built by deploy/macos/install-relay.sh with the repository as the context:
#
#   docker compose -f deploy/macos/compose.yaml build
#
# The image holds the relay only: no Things code path is reachable, no
# Keychain, no audit DB. compose.yaml runs it read-only, as a non-root user,
# with every capability dropped.

# node:22-alpine, pinned to the multi-arch index digest (arm64 and amd64).
# Bump deliberately: docker buildx imagetools inspect node:22-alpine
ARG NODE_IMAGE=node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498

FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY package.json package-lock.json tsconfig.json tsconfig.relay.json ./
# No install scripts: the relay needs nothing native, and better-sqlite3
# (things-mcp's audit log) is never loaded here.
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src ./src
# Compile the relay alone: the whole project peaks near 260 MiB in tsc, the
# relay near 160 MiB, and the build shares the VM's memory with Docker.
RUN npx tsc -p tsconfig.relay.json && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
WORKDIR /opt/things-relay
# The relay runs node and nothing else: drop npm and yarn from the image.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
           /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg
COPY --from=build /src/package.json ./package.json
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/dist/relay ./dist/relay

# Owner-only directories the two named volumes mount over. A new volume
# copies this owner and mode, so the relay's own permission checks pass.
RUN mkdir -p /var/lib/things-relay/state /var/lib/things-relay/credentials \
 && chown node:node /var/lib/things-relay/state /var/lib/things-relay/credentials \
 && chmod 700 /var/lib/things-relay/state /var/lib/things-relay/credentials

USER node

# Inside the container the listeners bind eth0, the container's own private
# address; compose publishes them on the Mac's 127.0.0.1 only. Tailscale on
# the Mac is the one proxy in front, so trust exactly one hop.
ENV THINGS_RELAY_LISTEN=@eth0:8787 \
    THINGS_RELAY_AGENT_LISTEN=@eth0:8788 \
    THINGS_RELAY_STATE_DIR=/var/lib/things-relay/state \
    THINGS_RELAY_CREDENTIALS_DIR=/var/lib/things-relay/credentials \
    THINGS_RELAY_TRUST_PROXY=1

EXPOSE 8787 8788
ENTRYPOINT ["node", "dist/relay/cli.js"]
CMD ["serve"]
