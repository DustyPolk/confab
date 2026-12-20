#!/bin/sh
# Edits the env file for docs/deployment.md, "Upgrading from a Team Chat
# install (0.2.0-beta.1)".
#
#   sh migrate-team-chat-env.sh copy <env file>     adds a CONFAB_* copy of each TEAM_CHAT_* line (step 3)
#   sh migrate-team-chat-env.sh remove <env file>   deletes the TEAM_CHAT_* lines (step 8)
#
# Both rewrite the file in place. A replacement file, as sed -i writes, would
# belong to whoever runs this, and an operator who is not root cannot give it
# group 65532, through which workerd reads the file.
set -eu

action=${1:-}
file=${2:-}
if [ -z "$file" ] || { [ "$action" != copy ] && [ "$action" != remove ]; }; then
  echo "Usage: sh $0 copy|remove <env file>" >&2
  exit 2
fi
if [ ! -f "$file" ]; then
  echo "$file is not a file; nothing was changed." >&2
  exit 1
fi
if [ ! -w "$file" ]; then
  echo "$(id -un) cannot write $file; run this as its owner or as root. Nothing was changed." >&2
  exit 1
fi

# Bytes, not characters: under a UTF-8 locale GNU grep treats a line with a
# byte that is not UTF-8 as binary and prints nothing for it.
LC_ALL=C
export LC_ALL
# The shell cannot hold a NUL byte, so a rewrite would drop it.
if [ "$(tr -d '\000' < "$file" | wc -c)" -ne "$(wc -c < "$file")" ]; then
  echo "$file holds a NUL byte, which an env file never needs; remove it first. Nothing was changed." >&2
  exit 1
fi

if [ "$action" = remove ]; then
  if ! sed -n '/^TEAM_CHAT_/p' "$file" | grep -q .; then
    echo "$file has no TEAM_CHAT_ lines; nothing was changed."
    exit 0
  fi
  rest=$(sed '/^TEAM_CHAT_/d' "$file")
  if [ -n "$rest" ]; then
    printf '%s\n' "$rest" > "$file"
  else
    : > "$file"
  fi
  echo "Removed the TEAM_CHAT_ lines from $file."
  exit 0
fi

# A CONFAB_ name the file already sets keeps its value, so a second run adds
# nothing and an operator's own CONFAB_ setting is never overridden.
added=""
kept=""
while IFS= read -r line; do
  [ -n "$line" ] || continue
  name=${line%%[=:]*}
  name=${name%%[[:space:]]*}
  if grep -q "^$name[[:space:]]*[=:]" "$file"; then
    kept="$kept $name"
  else
    added="$added$line
"
  fi
done <<EOF
$(sed -n 's/^TEAM_CHAT_/CONFAB_/p' "$file")
EOF

if [ -z "$added" ]; then
  echo "$file needs no CONFAB_ copies; nothing was changed.${kept:+ Already set:$kept.}"
  exit 0
fi
# Without a final newline the first copy would join the last line.
if [ -n "$(tail -c1 "$file")" ]; then
  echo >> "$file"
fi
printf '%s' "$added" >> "$file"
echo "Added to $file:"
printf '%s' "$added" | sed 's/[=:].*//; s/^/  /'
if [ -n "$kept" ]; then
  echo "Already set, so not copied:$kept"
fi
case $added in
  *CONFAB_HTTP_BIND* | *CONFAB_HTTPS_BIND*)
    echo "CONFAB_HTTP_BIND and CONFAB_HTTPS_BIND now set the host addresses Caddy publishes ports 80 and 443 on, once .env links to $file." \
      "0.2.0-beta.1 ignored the TEAM_CHAT_ names in this file. Check that the addresses are the ones you want."
    ;;
esac
