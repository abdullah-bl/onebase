import { cronJobs } from "onebase/server";
import { internal } from "./_generated/api";

const crons = cronJobs();
crons.interval("drop idle players", { seconds: 5 }, internal.game.prune);
export default crons;
