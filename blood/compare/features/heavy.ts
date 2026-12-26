import { query } from "onebase/server";
import { v } from "onebase/values";

/** Only computes: counts the primes below `n`, then sorts and joins as many made-up words. */
export const compute = query({
  args: { n: v.number(), salt: v.number() },
  handler: async (_ctx, { n, salt }) => {
    const composite = new Uint8Array(n);
    let primes = 0;
    for (let i = 2; i < n; i++) {
      if (composite[i]) continue;
      primes++;
      for (let j = i * i; j < n; j += i) composite[j] = 1;
    }
    let x = salt >>> 0;
    const words = Array.from({ length: n / 100 }, () => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0), x.toString(36)));
    return { primes, last: words.sort((a, b) => (a < b ? -1 : 1)).map((w) => w.toUpperCase()).join(" ").length };
  },
});
