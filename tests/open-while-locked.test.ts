// Opening a SQLite database that another process is writing to, as a server that is just stopping does.

import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteDriver } from "../src/engine/driver";

const dir = mkdtempSync(join(tmpdir(), "onebase-open-locked-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("waits for the other process instead of failing with 'database is locked'", async () => {
  const path = join(dir, "data.db");
  await new SqliteDriver(path).close();
  // Another process, as opening blocks this one's only thread.
  const other = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const db = new (require("bun:sqlite").Database)(${JSON.stringify(path)});
       db.run("BEGIN IMMEDIATE");
       console.log("holds it");
       await Bun.sleep(400);
       db.run("COMMIT");`,
    ],
    { stdout: "pipe", stderr: "inherit" },
  );
  await other.stdout.getReader().read();
  const driver = new SqliteDriver(path);
  await driver.write((tx) => tx.run("CREATE TABLE after_it (n INTEGER)"));
  await driver.close();
  expect(await other.exited).toBe(0);
}, 20_000);
