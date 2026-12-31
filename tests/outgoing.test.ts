// How many HTTP requests the server sends at a time: Bun's limit, the variable that raises it, and the
// warning for servers that were started without it.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requestLimit, watchOutgoing } from "../src/outgoing";
import { until } from "./helpers";

const NAME = "BUN_CONFIG_MAX_HTTP_REQUESTS";
const root = mkdtempSync(join(tmpdir(), "onebase-outgoing-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** The value the Docker image runs with. */
const dockerfile = readFileSync(join(import.meta.dir, "../Dockerfile"), "utf8");
const IMAGE = new RegExp(`^ENV ${NAME}=(\\d+)$`, "m").exec(dockerfile.slice(dockerfile.lastIndexOf("\nFROM ")))?.[1];

/** This environment, with only the given value of the variable. */
const envWith = (value: string | undefined) => {
  const env = { ...process.env };
  delete env[NAME];
  return value === undefined ? env : { ...env, [NAME]: value };
};

/** A service that answers nobody until release(). */
function slowService() {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const seen = { open: 0 };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    fetch: async () => {
      seen.open++;
      await released;
      return new Response("ok");
    },
  });
  return { url: `http://127.0.0.1:${server.port}/`, seen, release, stop: () => server.stop(true) };
}

/** Waits until `n` requests are open at the service, and gives any more the time to come. */
async function settlesAt(service: ReturnType<typeof slowService>, n: number) {
  await until(() => service.seen.open >= n, 15_000);
  await Bun.sleep(200);
  return service.seen.open;
}

test("the Docker image raises the limit", () => {
  expect(requestLimit(IMAGE)).toBeGreaterThan(256);
});

// If Bun renames the variable, or changes its default, this says so.
test.each([[undefined], ["300"], ["0"], ["65536"], ["many"], [IMAGE]])(`Bun goes by ${NAME}=%s as requestLimit() says`, async (value) => {
  const service = slowService();
  const asked = 320;
  const child = Bun.spawn([process.execPath, "-e", `await Promise.all(Array.from({ length: ${asked} }, () => fetch(${JSON.stringify(service.url)}).then((r) => r.text())))`], {
    cwd: root,
    env: envWith(value),
    stdout: "ignore",
    stderr: "ignore",
  });
  try {
    const expected = Math.min(asked, requestLimit(value));
    expect(await settlesAt(service, expected)).toBe(expected);
    service.release();
    expect(await child.exited).toBe(0);
    expect(service.seen.open).toBe(asked);
  } finally {
    child.kill();
    service.stop();
  }
}, 30_000);

test("warns once, and only when as many actions run as requests may be sent", async () => {
  const said: string[] = [];
  const pool = { running: 9 };
  const stop = watchOutgoing({ actionPool: pool as any, log: { info() {}, error() {}, warn: (line: string) => void said.push(line) } as any }, 10, 5);
  await Bun.sleep(50);
  expect(said).toEqual([]);
  pool.running = 10;
  await until(() => said.length > 0);
  await Bun.sleep(50);
  expect(said).toHaveLength(1);
  expect(said[0]).toContain(NAME);
  stop();
});

test("no warning after it was stopped, or without action workers", async () => {
  const said: string[] = [];
  const log = { info() {}, error() {}, warn: (line: string) => void said.push(line) } as any;
  const stop = watchOutgoing({ actionPool: { running: 10 } as any, log }, 10, 20);
  stop();
  const stopOther = watchOutgoing({ actionPool: null, log }, 10, 5);
  await Bun.sleep(60);
  stopOther();
  expect(said).toEqual([]);
});

describe("the compiled binary", () => {
  const binary = join(root, "onebase-bin");
  const dir = join(root, "project");

  beforeAll(async () => {
    mkdirSync(join(dir, "onebase"), { recursive: true });
    writeFileSync(
      join(dir, "onebase/calls.ts"),
      `import { action } from "onebase/server";
import { v } from "onebase/values";
export const out = action({ args: { url: v.string() }, handler: async (_ctx, { url }) => (await fetch(url)).text() });
export const near = action({ args: {}, handler: async () => "near" });
`,
    );
    // Bun doesn't see it here: the binary reads this file itself, when it's too late.
    writeFileSync(join(dir, ".env"), `${NAME}=2000\n`);
    const build = Bun.spawn([process.execPath, "run", "compile", "--outfile", binary], { cwd: join(import.meta.dir, ".."), stdout: "ignore", stderr: "pipe" });
    const errors = await new Response(build.stderr).text();
    if ((await build.exited) !== 0) throw new Error(errors);
  }, 60_000);

  async function serving(value: string | undefined, run: (call: (path: string, args: object) => Promise<any>, log: () => string) => Promise<void>) {
    const server = Bun.spawn([binary, "serve", "--port", "0", "--host", "127.0.0.1", "--data", join(root, `data-${value}`)], { cwd: dir, env: envWith(value), stdout: "pipe", stderr: "pipe" });
    let log = "";
    const read = async (stream: ReadableStream<Uint8Array>) => {
      for await (const chunk of stream) log += new TextDecoder().decode(chunk);
    };
    void read(server.stdout);
    void read(server.stderr);
    try {
      await until(() => /http:\/\/[\w.]+:\d+/.test(log), 15_000);
      const url = /http:\/\/[\w.]+:\d+/.exec(log)![0];
      // Not fetch(): this process has the same limit. node:http has none.
      const { request, Agent } = await import("node:http");
      const agent = new Agent({ maxSockets: Infinity });
      const call = (path: string, args: object) =>
        new Promise<any>((resolve, reject) => {
          const req = request(`${url}/api/action`, { method: "POST", agent, headers: { "Content-Type": "application/json" } }, (res) => {
            let body = "";
            res.on("data", (d) => (body += d));
            res.on("end", () => resolve(JSON.parse(body)));
          });
          req.on("error", reject);
          req.end(JSON.stringify({ path, args }));
        });
      await run(call, () => log);
    } finally {
      server.kill();
      await server.exited;
    }
  }

  test("sends as many requests at a time as the Docker image tells it to", async () => {
    const service = slowService();
    try {
      await serving(IMAGE, async (call, log) => {
        const calls = Array.from({ length: 320 }, () => call("calls:out", { url: service.url }));
        expect(await settlesAt(service, 320)).toBe(320);
        service.release();
        for (const r of await Promise.all(calls)) expect(r).toEqual({ status: "success", value: "ok" });
        expect(log()).not.toContain(NAME);
      });
    } finally {
      service.stop();
    }
  }, 60_000);

  test("without it, sends 256 at a time, says so, and goes on answering", async () => {
    const service = slowService();
    try {
      await serving(undefined, async (call, log) => {
        const calls = Array.from({ length: 320 }, () => call("calls:out", { url: service.url }));
        expect(await settlesAt(service, 256)).toBe(256); // not the 2000 in .env
        await until(() => log().includes(NAME));
        expect(log()).toContain("at most 256 HTTP requests at a time");
        expect(await call("calls:near", {})).toEqual({ status: "success", value: "near" });
        service.release();
        for (const r of await Promise.all(calls)) expect(r).toEqual({ status: "success", value: "ok" });
      });
    } finally {
      service.stop();
    }
  }, 60_000);
});
