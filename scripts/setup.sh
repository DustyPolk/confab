#!/bin/sh
# Writes the configuration a new Confab install needs, so that
# `docker compose up -d` is the only command left.
#
#   scripts/setup.sh chat.example.com you@example.com   # a server with a public name
#   scripts/setup.sh localhost                          # try it on this computer
#
# It creates env/production.env from the template and links .env to it. It
# never changes an existing file and starts nothing. It needs no Node.
set -eu

fail() {
  printf 'setup: %s\n' "$1" >&2
  exit 1
}

usage() {
  printf 'Usage: scripts/setup.sh <domain> <email>\n       scripts/setup.sh localhost\n' >&2
  exit 2
}

domain=${1:-}
email=${2:-}

if [ "$domain" = localhost ] && [ $# -eq 1 ]; then
  email=ops@localhost.test
elif [ $# -ne 2 ]; then
  usage
fi

# Both values go into the env file, so allow only the characters they can need.
case $domain in
  *[!a-z0-9.-]* | .* | *. | -* | *..*)
    fail "\"$domain\" is not a domain name. Give a lowercase name such as chat.example.com, without https:// or a port." ;;
  localhost | *.*) ;;
  *) fail "\"$domain\" is not a public domain name. Use a name such as chat.example.com, or localhost to try Confab here." ;;
esac
case $email in
  *[!A-Za-z0-9.@_+-]* | @* | *@ | *@*@*) fail "\"$email\" is not an email address." ;;
  *@*) ;;
  *) fail "\"$email\" is not an email address." ;;
esac

cd "$(dirname "$0")/.."
target=env/production.env

[ ! -e "$target" ] || fail "$target already exists, so nothing was changed. Edit it, or move it away to start over."
[ ! -e .env ] && [ ! -L .env ] || fail ".env already exists, so nothing was changed. Move it away first; it must be a link to $target."

umask 077
draft=$(mktemp env/setup.XXXXXX)
trap 'rm -f "$draft"' EXIT
trap 'exit 1' HUP INT TERM

if [ "$domain" = localhost ]; then
  site=http://localhost
  origin=http://localhost
else
  site=$domain
  origin=https://$domain
fi

sed -e "s|^APP_URL=.*|APP_URL=$origin|" \
  -e "s|^CONFAB_DOMAIN=.*|CONFAB_DOMAIN=$site|" \
  -e "s|^CONFAB_ACME_EMAIL=.*|CONFAB_ACME_EMAIL=$email|" \
  env/production.env.example > "$draft"

if [ "$domain" = localhost ]; then
  cat >> "$draft" <<'LOCAL'

# Added by scripts/setup.sh localhost: plain HTTP, reachable only from this computer.
SESSION_COOKIE_SECURE=false
CONFAB_HTTP_BIND=127.0.0.1
CONFAB_HTTPS_BIND=127.0.0.1
LOCAL
fi

# The file can hold a mail password, so only you and the server (group 65532) may read it.
chmod 640 "$draft"
if ! chgrp 65532 "$draft" 2>/dev/null; then
  echo "Giving the server's group (65532) read access to $target needs sudo."
  sudo chgrp 65532 "$draft" || fail "could not set the file's group, so nothing was changed. Run this again as a user who can use sudo."
fi
# Under sudo the file would belong to root; give it back to the person who ran it.
if [ "$(id -u)" = 0 ] && [ -n "${SUDO_UID:-}" ]; then
  chown "$SUDO_UID" "$draft"
fi

mv "$draft" "$target"
ln -s "$target" .env

cat <<DONE
Wrote $target for $origin.

Start Confab:
  docker compose up -d

Then get the one-time setup token and open $origin/setup:
  docker compose logs workerd | grep setupToken
DONE
