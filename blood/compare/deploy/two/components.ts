import { defineComponents } from "onebase/components";
import { rateLimiter } from "onebase/components/rate-limiter";

export default defineComponents({ limiter: rateLimiter({ rates: { posts: { kind: "fixed window", rate: 1, period: 3_600_000 } } }) });
