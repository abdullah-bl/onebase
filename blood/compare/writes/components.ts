// Without table hooks: an app that has them takes another way through the server, which ../platform.ts looks at.
import { defineComponents } from "onebase/components";
import { rateLimiter } from "onebase/components/rate-limiter";

export default defineComponents({ limiter: rateLimiter({ rates: { posts: { kind: "fixed window", rate: 2, period: 3_600_000 } } }) });
