// A server that is killed while it deletes files: file-deletes-crash.test.ts starts it, and says where it dies.
//   bun tests/file-deletes-child.ts <driver> <folder> <s3 url> <step> <n> [ids of files to delete, else it sweeps]

import { parseS3Url, S3Blobs } from "../src/engine/files";
import { Runtime } from "../src/engine/runtime";
import { mutation } from "../src/server";
import { v } from "../src/values";
import { DRIVERS, quiet } from "./helpers";

const [name, dir, url, step, n, ids] = process.argv.slice(2) as string[];
let left = Number(n);
/** Dies the n-th time it gets to `at`, if that's the step. */
const reach = (at: string) => {
  if (at === step && --left <= 0) process.kill(process.pid, "SIGKILL");
};
/** Dies before or after `method`. */
const around = (target: any, method: string, before: string, after: string) => {
  const original = target[method].bind(target);
  target[method] = async (...args: unknown[]) => {
    reach(before);
    const result = await original(...args);
    reach(after);
    return result;
  };
};

const blobs = new S3Blobs(parseS3Url(url!));
around(blobs, "remove", "before S3", "after S3");
const driver = DRIVERS.find((d) => d.name === name)!.make(dir!);
const remove = mutation({
  args: { ids: v.array(v.string()) },
  handler: async (ctx, { ids }) => {
    for (const id of ids) {
      await ctx.storage.delete(id as any);
      reach("in the mutation");
    }
  },
});
const runtime = new Runtime({ driver, schema: null, modules: { files: { remove } }, blobs, log: quiet, queryWorkers: 0, actionWorkers: 0 });
await runtime.init();
around(runtime.files, "existing", "committed", "looked");
around(runtime.files, "forgetDeleted", "before forgetting", "while forgetting");
if (ids) {
  await runtime.runMutation("files:remove", { ids: ids.split(",") });
  reach("answered");
} else await runtime.sweepDeleted();
await runtime.drain(10_000);
runtime.stop();
await driver.close();
process.exit(0);
