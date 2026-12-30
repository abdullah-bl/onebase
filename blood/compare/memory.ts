// Lets every single allocation of QuickJS fail in turn, while it compiles and runs the scripts in compare/memory, with checks
// for addresses, leaks and undefined behaviour. The server keeps an engine after a function wanted too much memory, so
// afterwards it has to work as if nothing had happened. Needs clang, patch and vendor/.
//   bun compare/memory.ts [original]     original: QuickJS without onebase's patch
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";

const blood = join(import.meta.dir, ".."), scripts = join(import.meta.dir, "memory"), work = mkdtempSync(join(tmpdir(), "onebase-memory-"));
let tried = 0, bad = 0;
try {
  if (process.argv[2] === "original") await $`cp ${blood}/vendor/quickjs-amalgam.c ${work}/quickjs-amalgam.c`;
  else await $`patch -s -F0 -o ${work}/quickjs-amalgam.c ${blood}/vendor/quickjs-amalgam.c ${blood}/engines/quickjs.patch`;
  await $`clang -w -O1 -g -fno-omit-frame-pointer -fsanitize=address,undefined -D__SANITIZE_ADDRESS__ -D_GNU_SOURCE -I${blood}/vendor ${scripts}/run.c ${work}/quickjs-amalgam.c -o ${work}/run -lm -lpthread`;

  const parts = 8, waiting: string[][] = [];
  for (const script of readdirSync(scripts).filter((f) => f.endsWith(".js")))
    for (const way of ["once", "on"]) for (let from = 0; from < parts; from++) waiting.push([script, way, String(from), String(parts)]);
  await Promise.all(Array.from({ length: Math.min(availableParallelism(), 16) }, async () => {
    for (let job; (job = waiting.shift()); ) {
      const out = await $`${work}/run ${job}`.cwd(scripts).env({ ...process.env, PARSE: "1" }).nothrow().text();
      const end = out.match(/tried (\d+) bad (\d+)\n$/);
      if (!end || !Number(end[1])) { bad++; console.log(`BAD ${job.join(" ")}: it broke off`); continue; }
      tried += Number(end[1]), bad += Number(end[2]);
      process.stdout.write(out.slice(0, end.index));
    }
  }));
} finally {
  rmSync(work, { recursive: true });
}
console.log(`${tried} allocations failed, ${bad} times something was wrong afterwards`);
process.exit(bad ? 1 : 0);
