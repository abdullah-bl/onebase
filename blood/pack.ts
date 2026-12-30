// Makes the file that's offered for download: bun pack.ts <output folder>, after
// `BLOOD_CPU=generic BLOOD_NO_RELR=1 blood build -o onebase_blood`.
// In it are the program, with an empty app inside so that it starts without another file, and the licences of what it's made of.

import { $ } from "bun";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { VERSION } from "../src/version";

/** The oldest glibc it has to run with: that of RHEL 9 and Amazon Linux 2023. Ubuntu 22.04 and Debian 12 have newer ones. */
const GLIBC = "2.34";

const here = import.meta.dir;
const out = process.argv[2] && resolve(process.argv[2]);
if (!out) {
  console.error("Usage: bun pack.ts <output folder>");
  process.exit(2);
}
const program = join(here, "onebase_blood");
const read = (file: string) => readFileSync(file, "utf8").trim();

// All that it asks of glibc, which are versions, and names like GLIBC_ABI_DT_RELR for what else a program may need of a newer one.
const asked = [...new Set((await $`readelf -VW ${program}`.text()).match(/\bGLIBC_\w+(\.\d+)*/g))];
const newer = asked.filter((name) => {
  const version = /^GLIBC_(\d+\.\d+(?:\.\d+)?)$/.exec(name)?.[1];
  return !version || Bun.semver.order(version.split(".").length === 2 ? `${version}.0` : version, `${GLIBC}.0`) > 0;
});
if (!asked.includes(`GLIBC_${GLIBC}`) || newer.length) {
  throw new Error(`The program should need glibc ${GLIBC}, but asks for ${(newer.length ? newer : asked).join(", ")}. For GLIBC_ABI_DT_RELR, build it with BLOOD_NO_RELR=1.
For functions, which \`objdump -T\` lists with their versions, engines/compat.c should have others.`);
}

const blood = dirname(realpathSync(Bun.which("blood")!));
const npm = (name: string) => {
  const folder = dirname(Bun.resolveSync(`${name}/package.json`, join(here, "../src/dashboard")));
  return `${name} ${JSON.parse(read(join(folder, "package.json"))).version}\n\n${read(join(folder, "LICENSE"))}`;
};
/** Every notice in it, once. */
const quickjs = [...new Set(read(join(here, "vendor/quickjs-amalgam.c")).match(/\/\*[\s\S]*?\*\//g)!.filter((comment) => /Copyright/.test(comment)))].map((comment) =>
  comment.replace(/^\/\*+\s?|\s*\*\/$/g, "").replace(/^ \* ?/gm, "").trim());
if (!quickjs.some((notice) => notice.includes("Fabrice Bellard") && notice.includes("Permission is hereby granted"))) throw new Error("vendor/quickjs-amalgam.c doesn't have its licence where it used to be.");

const notices = [
  ["onebase", read(join(here, "../LICENSE"))],
  ["Blood: its standard library, http and pg", `${read(join(blood, "LICENSE"))}\n\n${read(join(blood, "THIRD-PARTY-NOTICES.md"))}\n\n${read(join(blood, "UNICODE-LICENSE.txt"))}`],
  ["QuickJS-ng, changed by engines/quickjs.patch", quickjs.join("\n\n")],
  ["ICU", read(join(here, "vendor/icu/LICENSE"))],
  ["SQLite, changed by engines/sqlite.patch", "SQLite is in the public domain: https://sqlite.org/copyright.html"],
  ["The dashboard: Preact", npm("preact")],
  ["The dashboard: IBM Plex", `${npm("@fontsource-variable/ibm-plex-sans")}\n\n${npm("@fontsource/ibm-plex-mono")}`],
  ["The C++ library", "Parts of GCC's libstdc++ and libgcc are in the program, under the GPL 3 with the GCC Runtime Library Exception 3.1, which allows that:\nhttps://www.gnu.org/licenses/gcc-exception-3.1.html"],
].map(([title, text]) => `${"=".repeat(80)}\n${title}\n${"=".repeat(80)}\n\n${text}\n`).join("\n");

const readme = `onebase ${VERSION} in Blood, for Linux on ${process.arch === "x64" ? "Intel and AMD" : "ARM"} (64 bit)

This is a preview of onebase's next server. The onebase that people install is still the other one.

Start it, which makes onebase.sqlite, admin.key and files/ in this folder:

    ./onebase_blood                               # on 127.0.0.1:8090
    ./onebase_blood 8090 app.sqlite 0.0.0.0       # for other computers too

Then push an app to it, from the app's folder, with the onebase CLI. The key is in admin.key:

    ONEBASE_DEPLOY_KEY=<key> onebase deploy --url http://127.0.0.1:8090

It needs glibc ${GLIBC} or newer: Debian 12, Ubuntu 22.04, RHEL 9, Amazon Linux 2023, or later ones. Alpine doesn't have it. For
fetch, passwords and signed tokens it uses libraries of the system. In Debian and Ubuntu:

    apt install ca-certificates libcurl4 libargon2-1 libssl3

./onebase_blood --help has the rest, and https://github.com/abdullah-bl/onebase/tree/main/blood all of it.
What it's made of, and under which licences: NOTICES.
`;

const work = mkdtempSync(join(tmpdir(), "onebase-pack-"));
try {
  const name = `onebase_blood-linux-${process.arch}`;
  const folder = join(work, name);
  mkdirSync(folder);
  mkdirSync(join(work, "empty"));
  await $`bun ${join(here, "js/build.ts")} ${join(work, "empty")} ${join(folder, "onebase_blood")} ${program}`;
  writeFileSync(join(folder, "NOTICES"), notices);
  writeFileSync(join(folder, "README"), readme);
  mkdirSync(out, { recursive: true });
  const archive = join(out, `${name}.tar.gz`);
  await $`tar --owner=0 --group=0 -C ${work} -czf ${archive} ${name}`;
  console.log(`${archive}: ${(statSync(archive).size / 1e6).toFixed(1)} MB, ${(statSync(join(folder, "onebase_blood")).size / 1e6).toFixed(1)} unpacked`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
