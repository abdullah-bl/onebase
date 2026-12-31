// A server that is killed while it confirms a direct upload: upload-copies.test.ts starts it, and says where it dies.
//   bun tests/upload-copies-child.ts <driver> <folder> <s3 url> <id> <step>

import { parseS3Url, S3Blobs } from "../src/engine/files";
import { Runtime } from "../src/engine/runtime";
import { mutation } from "../src/server";
import { v } from "../src/values";
import { DRIVERS, quiet } from "./helpers";

const [name, dir, url, id, step] = process.argv.slice(2) as string[];
const reach = (at: string) => {
  if (at === step) process.kill(process.pid, "SIGKILL");
};
const blobs = new S3Blobs(parseS3Url(url!));
const { promote } = blobs.direct;
blobs.direct.promote = async (...args) => {
  reach("before the copy");
  await promote(...args);
  reach("after the copy");
};
const confirm = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const file = await ctx.storage.confirmUpload(id);
    reach("before the commit");
    return file;
  },
});
const driver = DRIVERS.find((d) => d.name === name)!.make(dir!);
const runtime = new Runtime({ driver, schema: null, modules: { m: { confirm } }, blobs, log: quiet, queryWorkers: 0, actionWorkers: 0 });
await runtime.init();
await runtime.runMutation("m:confirm", { id });
reach("after the commit");
process.exit(0);
