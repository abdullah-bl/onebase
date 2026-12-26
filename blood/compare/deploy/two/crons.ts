import { anyApi, cronJobs } from "onebase/server";

const crons = cronJobs();
crons.interval("tick", { seconds: 1 }, (anyApi as any).notes.tick, {});
export default crons;
