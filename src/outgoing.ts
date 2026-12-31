// Bun sends at most 256 HTTP requests at a time for the whole process, or as many as
// $BUN_CONFIG_MAX_HTTP_REQUESTS says. With 256 actions waiting for a slow service, the 257th waits for
// one of them to end, and so do uploads to S3 and sign-in emails. Bun reads the variable only as the
// process starts, so nothing here can raise the limit: the Docker image sets it, and elsewhere the
// server says what to do once it gets there.

import type { ActionPool } from "./engine/action-pool";
import type { Logger } from "./engine/runtime";

/** The number Bun goes by, given the variable's value. */
export function requestLimit(value: string | undefined): number {
  const n = /^\d+$/.test(value ?? "") ? Number(value) : 0;
  return n >= 1 && n <= 65_535 ? n : 256;
}

// Read as this file loads, before onebase reads .env files: Bun doesn't see what a binary finds there.
const LIMIT = requestLimit(process.env.BUN_CONFIG_MAX_HTTP_REQUESTS);

/** Warns once, when as many actions are running as Bun sends requests. Returns what stops the looking. */
export function watchOutgoing(runtime: { actionPool: ActionPool | null; log: Logger }, limit = LIMIT, everyMs = 1_000): () => void {
  const timer = setInterval(() => {
    const running = runtime.actionPool?.running ?? 0;
    if (running < limit) return;
    clearInterval(timer);
    runtime.log.warn(
      `${running} actions are running, and Bun sends at most ${limit} HTTP requests at a time: past that, they wait for each other's to end. ` +
        `If they call other services, start the server with a higher BUN_CONFIG_MAX_HTTP_REQUESTS (${limit < 1024 ? 1024 : limit * 2}, say) in its environment, not in a .env file.`,
    );
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
