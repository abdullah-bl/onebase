import { anyApi, cronJobs } from "onebase/server";

const crons = cronJobs();
crons.interval("tick", { seconds: 1 }, anyApi.jobs.note, { what: "cron" });
export default crons;
