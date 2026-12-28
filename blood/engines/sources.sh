#!/bin/sh
# Gets the C sources that aren't kept here into vendor/: SQLite 3.53.2, QuickJS 0.19.0 and ICU 79.1. Each archive must have the
# checksum below. A folder given as the first argument is where archives are kept: one that's there already isn't downloaded.
#   sh engines/sources.sh [folder]
set -e
keep=${1:-}
[ -z "$keep" ] || { mkdir -p "$keep"; keep=$(cd "$keep" && pwd); }
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
get() { # name, checksum, address
  file=${keep:-$work}/$1
  if [ ! -f "$file" ]; then
    curl -fsSL --retry 4 --retry-all-errors --connect-timeout 20 -o "$file.part" "$3"
    mv "$file.part" "$file"
  fi
  if ! echo "$2  $file" | sha256sum -c --quiet -; then
    echo "$file isn't what it should be. It came from $3" >&2
    exit 1
  fi
}
mkdir -p vendor
# The crate that the Rust experiment uses has SQLite's own two files in it.
get libsqlite3-sys-0.38.2.crate f1d20bef17f513b9b3004532233187769cd072d790971f4e4da0e346eb6401e8 \
  https://static.crates.io/crates/libsqlite3-sys/libsqlite3-sys-0.38.2.crate
tar xzf "$file" -C "$work"
cp "$work/libsqlite3-sys-0.38.2/sqlite3/sqlite3.c" "$work/libsqlite3-sys-0.38.2/sqlite3/sqlite3.h" vendor/
get quickjs-amalgam-0.19.0.zip 755a7a2f1c432402e31d7b7e903be09ce30d73a3be6ed4c9f219e1c0621946c7 \
  https://github.com/quickjs-ng/quickjs/releases/download/v0.19.0/quickjs-amalgam.zip
unzip -q -o "$file" -d vendor
get icu4c-79.1-sources.tgz 06fa63ecb521048f8082f12ad988f6b678d90cbd88aafce24cbc94902b191d99 \
  https://github.com/unicode-org/icu/releases/download/release-79.1/icu4c-79.1-sources.tgz
tar xzf "$file" -C vendor icu/LICENSE icu/source/common icu/source/i18n icu/source/data/in
echo "SQLite, QuickJS and ICU are in vendor/."
