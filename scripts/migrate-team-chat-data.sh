#!/bin/sh
# Copies a 0.2.0-beta.1 (Team Chat) /data directory into an empty Confab /data
# directory. See docs/deployment.md, "Upgrading from a Team Chat install
# (0.2.0-beta.1)".
#
#   sh migrate-team-chat-data.sh <old /data> <new, empty /data>
#
# The rename changed three names workerd stores data under: the Durable Object
# directory (<worker>-Workspace), the Workspace object's file (its id comes
# from the Worker name), and the R2 bucket that starts every object key (each
# object's metadata file is named after the MD5 of its key). The old directory
# is only read.
set -eu

from=$1
to=$2
stage=$to/.team-chat-migration
old_id=731e744d110c31f9ee8b1c826a98dc7a8979288de6249bae6810315df8701816
new_id=94feddb11cdf167596511ea21b525ab259babe3669a0c3f9f2161627d68c6171
old_bucket=team-chat-attachments
new_bucket=confab-attachments
# docker volume rm refuses a volume that a container, even a stopped one, uses.
recreate="Remove the new data volume and create it again (docker compose down, docker volume rm confab_data, then docker compose create)."
partial="$to holds a partial copy and no Workspace. $recreate"

if [ ! -f "$from/team-chat-Workspace/$old_id.sqlite" ]; then
  echo "$from has no Team Chat Workspace ($from/team-chat-Workspace/$old_id.sqlite); nothing was copied." >&2
  exit 1
fi
if [ -e "$from/confab-Workspace" ]; then
  echo "$from already has a confab-Workspace directory; nothing was copied. It is not a volume only 0.2.0-beta.1 wrote: find out which Workspace holds the current data before you move anything." >&2
  exit 1
fi
if [ ! -d "$to" ] || [ -n "$(ls -A "$to")" ]; then
  echo "$to is not empty; nothing was copied. $recreate" >&2
  exit 1
fi

# Everything happens in $stage, and the Workspace moves into place last: a run
# that stops partway leaves workerd no Workspace to start on, and a second run
# refuses the volume as not empty.
mkdir "$stage"
cp -a "$from/." "$stage/"
mv "$stage/team-chat-Workspace" "$stage/confab-Workspace"
for suffix in "" -wal -shm; do
  if [ -e "$stage/confab-Workspace/$old_id.sqlite$suffix" ]; then
    mv "$stage/confab-Workspace/$old_id.sqlite$suffix" "$stage/confab-Workspace/$new_id.sqlite$suffix"
  fi
done
if [ ! -f "$stage/confab-Workspace/$new_id.sqlite" ]; then
  echo "The Workspace file did not reach confab-Workspace/$new_id.sqlite. $partial" >&2
  exit 1
fi

moved=0
for file in "$stage"/r2/objects/*; do
  [ -f "$file" ] || continue
  key=$(sed -n "s/.*\"key\":\"\\($old_bucket\\/[^\"]*\\)\".*/\\1/p" "$file")
  [ -n "$key" ] || continue
  case "$key" in
    *[!A-Za-z0-9_./-]*)
      echo "R2 object key $key has characters this script does not handle. $partial Report the key." >&2
      exit 1
      ;;
  esac
  new_key="$new_bucket/${key#"$old_bucket"/}"
  new_file="$stage/r2/objects/$(printf %s "$new_key" | md5sum | cut -c1-32)"
  sed "s|\"key\":\"$key\"|\"key\":\"$new_key\"|" "$file" > "$new_file"
  rm "$file"
  moved=$((moved + 1))
done

# find exits 0 when an mv it runs fails, so check what is left before the
# Workspace moves.
find "$stage" -mindepth 1 -maxdepth 1 ! -name confab-Workspace -exec mv {} "$to/" \;
if [ "$(ls -A "$stage")" != confab-Workspace ]; then
  echo "Not everything moved out of $stage. $partial" >&2
  exit 1
fi
mv "$stage/confab-Workspace" "$to/confab-Workspace"
rmdir "$stage"

echo "Copied $from to $to: the Workspace file is now confab-Workspace/$new_id.sqlite and $moved R2 objects moved to bucket $new_bucket."
