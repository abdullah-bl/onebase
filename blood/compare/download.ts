// Tries the file that pack.ts makes, as someone who downloads it would: unpacks it, starts the program in a container that has nothing
// of onebase's or Blood's, pushes examples/chat to it with onebase's CLI, uses that, and starts it again.
//   bun compare/download.ts <archive> <image>...     ONEBASE_SERVER is the CLI (or ../dist/onebase). Needs Docker.
import { $ } from "bun";
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [archive, ...images] = process.argv.slice(2);
if (!archive || !images.length) {
  console.error("Usage: bun compare/download.ts <archive> <image>...");
  process.exit(2);
}
const cli = resolve(process.env.ONEBASE_SERVER ?? join(import.meta.dir, "../../dist/onebase"));
const KEY = "download-test-key-that-is-long-enough";
let bad = 0;

const unpacked = mkdtempSync(join(tmpdir(), "onebase-download-"));
// The CLI writes next to the functions, so it gets a copy. There, `onebase` is still found.
const app = join(import.meta.dir, ".onebase", `download-${process.pid}`);
process.once("exit", () => [unpacked, app].forEach((folder) => rmSync(folder, { recursive: true, force: true })));
await $`tar xzf ${resolve(archive)} -C ${unpacked}`;
const folder = join(unpacked, readdirSync(unpacked)[0]!);
for (const file of ["onebase_blood", "NOTICES", "README"]) if (!existsSync(join(folder, file))) throw new Error(`There's no ${file} in ${archive}.`);
for (const part of ["onebase", "public"]) cpSync(join(import.meta.dir, "../../examples/chat", part), join(app, part), { recursive: true });

async function use(image: string) {
  const id = (await $`docker run -d --memory 512m --cpus 1 -p 127.0.0.1::8090 -e ONEBASE_ADMIN_KEY=${KEY} -v ${folder}:/opt/onebase:ro -w /srv ${image} /opt/onebase/onebase_blood 8090 app.sqlite 0.0.0.0`.text()).trim();
  const check = (good: boolean, what: string) => {
    if (!good) throw new Error(what);
  };
  try {
    let url = "";
    const started = async () => {
      // Docker gives it another port each time.
      for (const end = Date.now() + 10_000; Date.now() < end; await Bun.sleep(100)) {
        url = `http://${(await $`docker port ${id} 8090`.nothrow().quiet().text()).trim()}`;
        const health = await fetch(`${url}/api/health`).then((res) => res.json(), () => null);
        if (health) return health as { functions: number; deployment: string | null };
      }
      throw new Error("it doesn't start");
    };
    const run = async (path: string, args: unknown) => {
      const res = (await (await fetch(`${url}/api/run`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path, args }) })).json()) as any;
      check(res.status === "success", `${path}: ${res.errorMessage}`);
      return res.value;
    };
    const bodies = async () => (await run("messages:list", { channel: (await run("channels:list", {}))[0]._id })).map((m: any) => m.body).join();

    check((await started()).functions === 0, "it doesn't start empty");
    check((await $`docker logs ${id}`.quiet().text()).includes("There's no app here yet."), "it doesn't say how to push an app");
    const pushed = await $`${cli} deploy --url ${url}`.cwd(app).env({ ...process.env, ONEBASE_DEPLOY_KEY: KEY }).nothrow().quiet();
    check(pushed.exitCode === 0, `onebase deploy: ${pushed.stdout}${pushed.stderr}`);
    await run("messages:send", { channel: await run("channels:getOrCreate", { name: "general" }), author: "A", body: "one" });
    const hook = await fetch(`${url}/hooks/post`, { method: "POST", body: JSON.stringify({ channel: "general", body: "two" }) });
    check(hook.ok, `the HTTP route answers ${hook.status}`);
    check((await bodies()) === "one,two", `the messages are ${await bodies()}`);
    check((await (await fetch(url)).text()).includes("<html"), "the page isn't there");

    await $`docker restart ${id}`.quiet();
    check(!!(await started()).deployment, "after a restart the app is gone");
    check((await bodies()) === "one,two", `after a restart the messages are ${await bodies()}`);
    console.log(`ok   ${image}`);
  } catch (err) {
    bad++;
    const said = await $`docker logs ${id}`.nothrow().quiet();
    console.log(`BAD  ${image}: ${(err as Error).message}\nWhat the server said:\n${said.stdout}${said.stderr}`);
  } finally {
    await $`docker rm -f ${id}`.nothrow().quiet();
  }
}
await Promise.all(images.map(use));
process.exit(bad ? 1 : 0);
