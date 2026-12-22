# Development-only image: Node 26 LTS, pnpm, esbuild, and the pinned workerd
# binary. The hardened production image is a separate multi-stage build.
FROM node:26.12.1-trixie-slim@sha256:94816674c62774da0d099a947bf4613b9e1972a2733abd0d0cd80e795f8411d0

ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    CI=true

# workerd initializes its TLS stack at startup and needs the system CA bundle
# even when it serves plain HTTP; the slim Node image ships without one.
RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Pin pnpm to the version in package.json's packageManager field.
RUN npm install --global pnpm@12.29.0

WORKDIR /app

# Dependencies are installed into the image. Compose bind-mounts source over
# /app/src so edits hot-reload; rebuild this image when dependencies change.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

# Copy the pinned native workerd binary to a stable path. It runs as PID 1, so
# it must be the binary itself rather than the npm shim (which spawns a child
# process and does not forward signals).
RUN node -e 'const fs=require("node:fs"),path=require("node:path"),{createRequire}=require("node:module");const pkg=process.arch==="arm64"?"@cloudflare/workerd-linux-arm64":"@cloudflare/workerd-linux-64";const r=createRequire(require.resolve("workerd/package.json"));const bin=path.join(path.dirname(r.resolve(pkg+"/package.json")),"bin","workerd");fs.copyFileSync(bin,"/usr/local/bin/workerd");fs.chmodSync("/usr/local/bin/workerd",0o755);'

# Configuration defaults; Compose overrides the editable ones with bind mounts.
COPY tsconfig*.json vite.config.ts wrangler.jsonc wrangler.dev.jsonc ./
COPY env ./env
