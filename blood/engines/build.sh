#!/bin/sh
# Compiles ICU, for what depends on the language, to vendor/lib/libicu.a: once, as it takes the
# longest. Only the file that engines/icu.patch corrects is compiled each time.
# And the JavaScript engine and SQLite to vendor/lib/libengine.a. package.blood links both. The engine first with counters in
# them, to run an app and see which paths matter, then for real: every call takes 10 to 20% less than with -O3 alone.
# Run it once, and again when one of the C files here, src/hot.blood, src/temporal.blood, a patch or vendor/ has changed. Needs clang
# and its llvm-profdata, patch, bun and blood.
set -e
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
profdata=$(clang -print-prog-name=llvm-profdata) # of the same version, where several are installed
command -v "$profdata" > /dev/null || profdata=$(ls /usr/bin/llvm-profdata-* | tail -1)
icu=vendor/icu/source
flags="-I$work -Ivendor -Iengines -I$icu/common -I$icu/i18n -w -O3 -fPIC"
# The flags are the ones SQLite's own guide recommends for speed: one thread uses a connection, and nobody asks for its
# statistics. And fdatasync, which waits a third as long as fsync: all it leaves out is when the file was changed.
sqlite="-DSQLITE_THREADSAFE=2 -DSQLITE_DEFAULT_MEMSTATUS=0 -DSQLITE_DEFAULT_WAL_SYNCHRONOUS=1
  -DSQLITE_LIKE_DOESNT_MATCH_BLOBS -DSQLITE_MAX_EXPR_DEPTH=0 -DSQLITE_OMIT_DECLTYPE -DSQLITE_OMIT_DEPRECATED
  -DSQLITE_OMIT_SHARED_CACHE -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_USE_ALLOCA -DSQLITE_ENABLE_FTS5
  -DSQLITE_ENABLE_DBPAGE_VTAB -DHAVE_FDATASYNC=1"
mkdir -p vendor/lib
if [ ! -f vendor/lib/libicu.a ]; then
  echo "Compiling ICU, which takes a few minutes."
  data=$(basename "$icu"/data/in/icudt*l.dat l.dat)
  bun engines/icudata.ts "$icu/data/in/${data}l.dat" "$work/icu.dat"
  mkdir "$work/icu"
  # The data becomes a part of the program: it's read from the file when it's used, and every process shares it.
  printf '.section .rodata\n.balign 16\n.globl %s_dat\n%s_dat:\n.incbin "%s"\n.section .note.GNU-stack,"",%%progbits\n' \
    "$data" "$data" "$work/icu.dat" > "$work/icu/data.s"
  clang -c "$work/icu/data.s" -o "$work/icu/data.o"
  # One name can be in both folders, so an object is named after its folder too.
  for part in common i18n; do
    for file in "$icu/$part"/*.cpp; do echo "$file $work/icu/$part-$(basename "$file" .cpp).o"; done
  done | xargs -P "$(nproc)" -n 2 sh -c 'clang++ -std=c++17 -w -O2 -fPIC -ffunction-sections -fdata-sections -DU_COMMON_IMPLEMENTATION -DU_I18N_IMPLEMENTATION \
    -DU_STATIC_IMPLEMENTATION -DU_CHARSET_IS_UTF8=1 -I'"$icu"'/common -I'"$icu"'/i18n -c "$0" -o "$1"'
  # With the C++ library it needs, so that the server doesn't ask the system for one.
  { echo "CREATE $work/libicu.a"
    for object in "$work"/icu/*.o; do echo "ADDMOD $object"; done
    for library in libstdc++.a libgcc_eh.a; do echo "ADDLIB $(clang++ -print-file-name=$library)"; done
    printf 'SAVE\nEND\n'; } | ar -M
  mv "$work/libicu.a" vendor/lib/libicu.a
fi
patch -s -F0 -o "$work/chnsecal.cpp" "$icu/i18n/chnsecal.cpp" engines/icu.patch || {
  echo "engines/icu.patch doesn't fit vendor/icu, which must be ICU 79.1." >&2
  exit 1
}
clang++ -std=c++17 -w -O2 -fPIC -ffunction-sections -fdata-sections -DU_I18N_IMPLEMENTATION -DU_STATIC_IMPLEMENTATION \
  -DU_CHARSET_IS_UTF8=1 -I"$icu/common" -I"$icu/i18n" -c "$work/chnsecal.cpp" -o "$work/i18n-chnsecal.o"
ar r vendor/lib/libicu.a "$work/i18n-chnsecal.o"
# No fuzz: made for another version of QuickJS, the changes could end up in the wrong place.
patch -s -F0 -o "$work/quickjs-amalgam.c" vendor/quickjs-amalgam.c engines/quickjs.patch || {
  echo "engines/quickjs.patch doesn't fit vendor/quickjs-amalgam.c, which must be the one of QuickJS 0.19.0." >&2
  exit 1
}
patch -s -F0 -o "$work/sqlite3.c" vendor/sqlite3.c engines/sqlite.patch || {
  echo "engines/sqlite.patch doesn't fit vendor/sqlite3.c, which must be the one of SQLite 3.53.2." >&2
  exit 1
}
# What the engine calls in hot.blood, for the program that counts. The server has its own copy, from the same file.
mkdir "$work/hot"
cp src/hot.blood src/sqlite.blood src/temporal.blood "$work/hot/"
cat > "$work/hot/package.blood" << 'END'
Package {
    name: "onebase_hot"
    toolchain: "0.0.28"
    ffi: Ffi { symbols: ["sqlite3_*", "memcpy", "strlen", "ob_*"] }
}
END
(cd "$work/hot" && blood build . --emit staticlib -o "$work/libhot.a")
bun js/build.ts compare/onebase "$work/app.js" > /dev/null
clang $flags -c engines/services.c -o "$work/services.o" &
clang $flags -c engines/postgres.c -o "$work/postgres.o" &
clang $flags -c engines/private.c -o "$work/private.o" &
clang $flags -c engines/train.c -o "$work/train.o" &
clang $flags $sqlite -fprofile-generate="$work/counts" -c "$work/sqlite3.c" -o "$work/counting-sqlite.o" &
clang $flags -fprofile-generate="$work/counts" -c engines/quickjs.c -o "$work/counting.o"
wait
link="$work/train.o $work/services.o $work/postgres.o $work/private.o $work/libhot.a vendor/lib/libicu.a -lm -lpthread -ldl"
clang -fprofile-generate="$work/counts" "$work/counting.o" "$work/counting-sqlite.o" $link -o "$work/counting"
"$work/counting" "$work/app.js" "$work/a.sqlite" 4000 > /dev/null
"$work/counting" "$work/app.js" "$work/b.sqlite" 2000 long > /dev/null
"$profdata" merge "$work/counts" -o "$work/profile"
clang $flags $sqlite -fprofile-use="$work/profile" -c "$work/sqlite3.c" -o "$work/sqlite.o"
clang $flags -fprofile-use="$work/profile" -c engines/quickjs.c -o "$work/quickjs.o"
rm -f vendor/lib/libengine.a
ar rcs vendor/lib/libengine.a "$work/quickjs.o" "$work/sqlite.o"
clang "$work/quickjs.o" "$work/sqlite.o" $link -o "$work/train"
"$work/train" "$work/app.js" "$work/c.sqlite" 8000
echo "The same, run by onebase's own code:"
"$work/train" "$work/app.js" "$work/d.sqlite" 4000 long
