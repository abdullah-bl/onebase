// Runs the ECMAScript test suite and QuickJS's own tests on QuickJS with onebase's patch, with checks for addresses, leaks
// and undefined behaviour. Takes about two minutes on ten cores. Needs clang, patch, vendor/ and the source of QuickJS 0.19.0
// with the suite in its test262/, at the commit that its repository names:
//   git clone --depth 1 --branch v0.19.0 --recurse-submodules --shallow-submodules https://github.com/quickjs-ng/quickjs
//   bun compare/test262.ts quickjs [original]     original: without the patch
// QuickJS fails 64 of the runs without the patch too. They're in its test262_errors.txt, and any other counts as an error here.
import { mkdtempSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { $ } from "bun";

const blood = join(import.meta.dir, ".."), quickjs = resolve(process.argv[2] ?? "quickjs"), work = mkdtempSync(join(tmpdir(), "onebase-test262-"));
const threads = Number(process.env.THREADS ?? Math.max(1, Math.floor(availableParallelism() / 2)));
let bad = 0;
try {
  if (process.argv[3] === "original") await $`cp ${blood}/vendor/quickjs-amalgam.c ${work}/quickjs-amalgam.c`;
  else await $`patch -s -F0 -o ${work}/quickjs-amalgam.c ${blood}/vendor/quickjs-amalgam.c ${blood}/engines/quickjs.patch`;
  await $`clang -w -O2 -g -fsanitize=address,undefined -D__SANITIZE_ADDRESS__ -D_GNU_SOURCE -DQJS_BUILD_LIBC -I${quickjs} ${work}/quickjs-amalgam.c ${quickjs}/run-test262.c -o ${work}/run -lm -lpthread -ldl`;
  for (const [suite, args] of [["tests.conf", []], ["test262.conf", ["-a"]]] as const) {
    const run = await $`${work}/run -t ${threads} -c ${suite} ${args} 2>&1`.cwd(quickjs).nothrow().quiet();
    const text = run.stdout.toString(), result = text.match(/^Result: (.*)$/m)?.[1];
    const wrong = run.exitCode || !result || /^SUMMARY: \w+Sanitizer|: runtime error: /m.test(text);
    if (wrong) bad++, console.log(text.split("\n").filter((l) => /unexpected|Sanitizer|runtime error/.test(l)).slice(0, 40).join("\n"));
    console.log(`${wrong ? "BAD" : "ok "} ${suite}: ${result ?? "it broke off"}`);
  }
} finally {
  rmSync(work, { recursive: true });
}
process.exit(bad ? 1 : 0);
