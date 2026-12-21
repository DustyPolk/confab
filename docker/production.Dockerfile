# syntax=docker/dockerfile:1
# Multi-stage production image for Confab.
#
# Build stage (Node 26 LTS): installs locked dependencies, builds the Vite SPA
# into dist/web, and prebundles the Worker into dist/worker/index.js.
#
# Runtime stage (pinned cloudflare/workerd): contains only the prebundled
# Worker, the built SPA, and wrangler.jsonc. There is no shell, Node, package
# manager, or build tool in the runtime image; wrangler.jsonc sets
# `no_bundle: true`. State lives in the /data volume and configuration is read
# from a read-only env file mounted at /etc/confab/production.env.
#
# The build stage runs on the builder's own CPU (BUILDPLATFORM). Its output is
# plain JavaScript and the runtime stage has no RUN, so building for a second
# architecture needs no emulation.
FROM --platform=$BUILDPLATFORM node:26.12.1-trixie-slim AS build

ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    CI=true

# Pin pnpm to the version in package.json's packageManager field.
RUN npm install --global pnpm@12.29.0

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY tsconfig*.json vite.config.ts wrangler.jsonc ./
COPY scripts/build.mjs ./scripts/build.mjs
COPY src ./src

RUN pnpm build

FROM cloudflare/workerd:1.20261214.1 AS runtime

LABEL org.opencontainers.image.title="confab" \
      org.opencontainers.image.source="https://github.com/DustyPolk/confab" \
      org.opencontainers.image.url="https://github.com/DustyPolk/confab" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.description="Self-hosted Confab production image" \
      org.opencontainers.image.version="0.2.0-beta.2" \
      org.confab.workerd-version="1.20261214.1"

WORKDIR /app

# Only built runtime artifacts and the workerd config are copied; no source,
# node_modules, build tools, or shell exist in this stage.
COPY --from=build --chown=65532:65532 /app/dist /app/dist
COPY --from=build --chown=65532:65532 /app/wrangler.jsonc /app/wrangler.jsonc

# The pinned workerd image already runs as 65532:65532; state it explicitly.
USER 65532:65532

EXPOSE 8787

# Serve the prebundled Worker and built SPA, keep state in /data, and read
# bindings from the read-only env file mounted by Compose. SIGTERM drains
# requests and closes SQLite; Compose allows a 30-second stop grace period.
# 0.0.0.0, not *, because * needs IPv6, which some servers turn off in the kernel.
ENTRYPOINT ["/usr/local/bin/workerd"]
CMD ["serve", "/app/wrangler.jsonc", "--experimental", "--data-dir=/data", "--env-file=/etc/confab/production.env", "--socket-addr=http=0.0.0.0:8787"]
