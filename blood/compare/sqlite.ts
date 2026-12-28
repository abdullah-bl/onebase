// Runs SQLite's own tests on SQLite with onebase's patch and without it, and compares them file by file: how many tests ran and
// which ones failed. Both use a memory-mapped file, as the server does. Then all of it again with a log (WAL) in every test, which
// SQLite's tests aren't made for: thousands of them fail, but the same ones. Last, compare/sqlite.c changes documents with the
// UPDATE that leaves indexes alone, and with an ordinary one. Takes about three minutes on 16 cores. Needs clang, patch, vendor/,
// Tcl 8.6 with its headers, and the source of SQLite 3.53.2 with its tests:
//   https://sqlite.org/2026/sqlite-src-3530200.zip
//   bun compare/sqlite.ts sqlite-src-3530200 [folder with tclConfig.sh]
import { Database } from "bun:sqlite";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { $ } from "bun";

const blood = join(import.meta.dir, ".."), source = resolve(process.argv[2] ?? "sqlite-src-3530200"), tcl = process.argv[3];
const work = mkdtempSync(join(tmpdir(), "onebase-sqlite-")), jobs = Math.max(1, Math.floor(Number(process.env.THREADS ?? availableParallelism() / 2) / 4));
/** These wait for what never happens if every file has a log. */
const NEVER_END = ["lock4", "incrvacuum2", "sysfault"];
/** How many tests these have differs from run to run, or with the steps that SQLite takes. What fails in them must still be the same. */
const COUNT_VARIES = /\/(malloc|fts5bigtok)\.test$/;
let bad = 0;
const say = (ok: boolean, what: string) => (ok || bad++, console.log(`${ok ? "ok " : "BAD"} ${what}`));

async function build(which: string) {
  const dir = join(work, which);
  mkdirSync(dir);
  await $`CC=clang CFLAGS="-O2 -DSQLITE_DEBUG=1 -DSQLITE_DEFAULT_MMAP_SIZE=268435456" ${source}/configure --enable-all ${tcl ? [`--with-tcl=${resolve(tcl)}`] : []}`.cwd(dir).quiet();
  await $`make sqlite3.c`.cwd(dir).quiet();
  if (!readFileSync(join(dir, "sqlite3.c")).equals(readFileSync(join(blood, "vendor/sqlite3.c")))) throw new Error("The source doesn't give the sqlite3.c in vendor/.");
  if (which === "patched") await $`patch -s -F0 sqlite3.c ${blood}/engines/sqlite.patch`.cwd(dir);
  await $`make -j4 testfixture sqlite3`.cwd(dir).quiet();
}

/** The tests of a permutation: for each file, how it ended. */
async function run(which: string, tree: string, name: string, permutation: string, patterns: string[]) {
  const dir = join(work, `${which}-${name.replaceAll(" ", "-")}`); // the runner can't have a space in it
  mkdirSync(dir);
  await $`ln -s ${work}/${which}/testfixture ${work}/${which}/sqlite3 .`.cwd(dir);
  await $`./testfixture ${tree}/test/testrunner.tcl --jobs ${jobs} ${permutation} ${patterns}`.cwd(dir).nothrow().quiet();
  const db = new Database(join(dir, "testrunner.db"), { readonly: true });
  const rows = db.query("SELECT displayname AS file, state, ntest, nerr, output FROM jobs").all() as { file: string; state: string; ntest: number; nerr: number; output: string }[];
  return new Map(rows.map((r) => {
    const failed = [...(r.output ?? "").matchAll(/^!Failures on these tests: (.*)$/gm)].flatMap((m) => m[1]!.split(" ")).sort();
    return [r.file, { ended: r.state === "done" || r.state === "failed", tests: r.ntest ?? 0, errors: r.nerr ?? 0, all: JSON.stringify([r.state, COUNT_VARIES.test(r.file) ? "any" : r.ntest, r.nerr, failed]) }];
  }));
}

/** `most`: how many of its tests may fail. More of them, or hardly any tests, and it's the comparison itself that's broken. */
async function compare(name: string, most: number, tree: string, permutation: string, patterns: string[] = []) {
  const [a, b] = await Promise.all([run("patched", tree, name, permutation, patterns), run("original", tree, name, permutation, patterns)]);
  const others = [...a].filter(([file, r]) => !r.ended || r.all !== b.get(file)?.all);
  for (const [file, r] of others) console.log(`    ${file}\n      with the patch: ${r.all.slice(0, 300)}\n      without:        ${b.get(file)?.all.slice(0, 300)}`);
  const sum = (key: "tests" | "errors") => [...a.values()].reduce((n, r) => n + r[key], 0);
  const sound = sum("tests") > 300_000 && sum("errors") <= most;
  if (!sound) console.log(`    These aren't SQLite's tests as they should be: ${sum("tests")} tests, and ${sum("errors")} of them fail.`);
  say(sound && a.size === b.size && !others.length, `${name}: ${sum("tests")} tests in ${a.size} files, ${sum("errors")} fail, ${others.length} files end in another way than without the patch`);
}

try {
  await Promise.all([build("patched"), build("original")]);
  const logged = join(work, "logged"), list = join(logged, "test/permutations.test");
  cpSync(source, logged, { recursive: true });
  const text = readFileSync(list, "utf8"), changed = text.replace("  pragma mmap_size = 268435456;\n", "  pragma mmap_size = 268435456; pragma journal_mode = wal;\n");
  if (changed === text) throw new Error("test/permutations.test isn't as expected.");
  writeFileSync(list, changed);
  await $`clang -w -O1 -g -fsanitize=address,undefined -DSQLITE_DEBUG=1 -I${work}/patched ${blood}/compare/sqlite.c ${work}/patched/sqlite3.c -o ${work}/updates -lm -lpthread -ldl`;
  await Promise.all([compare("as they are", 100, source, "veryquick"), compare("with a log", 5000, logged, "mmap", NEVER_END.map((f) => `~${f}.test`))]);
  for (const [seed, triggers] of [[1, 0], [2, 0], [3, 1]]) {
    const run = await $`./updates ${seed} 10000 ${triggers} 2>&1`.cwd(work).nothrow().quiet();
    say(run.exitCode === 0, `updates that leave indexes alone${triggers ? ", with a trigger" : ""}: ${run.stdout.toString().trim().slice(0, 600)}`);
  }
} finally {
  rmSync(work, { recursive: true });
}
process.exit(bad ? 1 : 0);
