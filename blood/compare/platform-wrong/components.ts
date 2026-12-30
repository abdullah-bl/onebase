import { defineComponents } from "onebase/components";
import { aggregate } from "onebase/components/aggregate";
import { rateLimiter } from "onebase/components/rate-limiter";
import { shardedCounter } from "onebase/components/sharded-counter";
import { workflow } from "onebase/components/workflow";
import { workQueue } from "onebase/components/work-queue";

export default defineComponents({
  limiter: rateLimiter({ rates: { posts: { kind: "fixed window", rate: 3, period: 3_600_000 } } }),
  points: aggregate({ table: "counted", sortKey: (d: any) => d.points, namespace: (d: any) => d.group, sumValue: (d: any) => d.points }),
  hits: shardedCounter(),
  queue: workQueue({ maxParallelism: 2, retry: { maxAttempts: 2, initialBackoffMs: 20 } }),
  steps: workflow(),
});
