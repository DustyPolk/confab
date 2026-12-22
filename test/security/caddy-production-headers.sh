#!/usr/bin/env bash
# Runs docker/Caddyfile (the pinned Caddy image, internal CA) in front of a local workerd
# and prints the security headers the production path actually sends.
# Usage: pnpm build && test/security/caddy-production-headers.sh
# Needs podman or docker that can use host networking.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
work="$(mktemp -d)"
engine="$(command -v podman || command -v docker)"
port=18787
image="$(sed -n 's/^    image: \(caddy:.*\)$/\1/p' "$root/compose.yaml")"
name="tc-caddy-headers-$$"

cleanup() {
  "$engine" stop "$name" >/dev/null 2>&1 || true
  [[ -n "${workerd_pid:-}" ]] && kill "$workerd_pid" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

printf 'APP_URL=https://localhost:18443\nENVIRONMENT=production\n' >"$work/app.env"
"$root/node_modules/.bin/workerd" serve "$root/wrangler.jsonc" --experimental \
  --data-dir="$work" --env-file="$work/app.env" --socket-addr=http=127.0.0.1:$port \
  >"$work/workerd.log" 2>&1 &
workerd_pid=$!

sed -e "s/workerd:8787/127.0.0.1:$port/" \
  -e 's/^\tadmin off/\tadmin off\n\thttp_port 18080\n\thttps_port 18443/' \
  "$root/docker/Caddyfile" >"$work/Caddyfile"
"$engine" run -d --rm --name "$name" --network host \
  -e CONFAB_DOMAIN=localhost -e CONFAB_ACME_EMAIL=ops@example.test \
  -v "$work/Caddyfile:/etc/caddy/Caddyfile:ro,Z" "docker.io/library/$image" >/dev/null

for _ in $(seq 1 50); do
  curl -sk -o /dev/null https://localhost:18443/api/health && break
  sleep 0.2
done

for path in / /channels/general /api/health /api/nope /favicon.svg /assets/missing.js; do
  echo "== https $path"
  curl -sk -o /dev/null -D - "https://localhost:18443$path" |
    grep -iE '^HTTP|strict-transport|content-security|x-frame|x-content-type|referrer-policy|permissions-policy|cache-control'
done
echo "== http /"
curl -s -o /dev/null -D - http://localhost:18080/ | grep -iE '^HTTP|location'
