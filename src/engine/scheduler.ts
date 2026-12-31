// Scheduled jobs (ctx.scheduler.runAfter / runAt): the timer for the next due job, claiming and
// running jobs, and getting back the ones a stopped server left behind. Crons are CronRunner's.

import { BY_FUNCTION, BY_ID, BY_TIME } from "./dialect";
import { connectionLost, type Exec } from "./driver";
import type { Runtime } from "./runtime";

/**
 * Jobs one instance runs at the same time: this many scheduled mutations, and as many of everything
 * else. Those are mostly actions, which may wait on another service for minutes, so each kind has
 * its own slots and they never hold up a mutation.
 */
const MAX_RUNNING_JOBS = 20;
/** Finished, failed and canceled jobs are kept this long. */
const KEEP_FINISHED_MS = 7 * 86400_000;

/** A running job's lease, as text that sorts by time (13 digits until the year 2286). */
export const leaseMark = (at: number) => `lease:${String(Math.floor(at)).padStart(13, "0")}`;

/** Rows nobody needs any more are deleted this many at a time. More at once isn't faster, and everything else waits longer. */
const FORGET_ROWS = 100;
/** The oldest first, so that an index that ends with `at` finds them without reading others. MySQL takes a LIMIT only one level further in. */
export const forgetSql = (table: string, key: string, at: string, where = "") =>
  `DELETE FROM ${table} WHERE ${key} IN (SELECT ${key} FROM (SELECT ${key} FROM ${table} WHERE ${where}${at} < ? ORDER BY ${at} LIMIT ?) AS old)`;
/** One state at a time reads only those jobs in the (state, run_at) index. */
export const FORGET_SQL = forgetSql("_scheduled", "id", "run_at", "state = ? AND ");
/** A statement made by forgetSql(), and its parameters but the last. */
export type Forget = { sql: string; params: unknown[] };

/** Jobs run without being claimed only if their function took no longer than this the last time, waiting included. */
const QUICK_MS = 250;

type Job = { id: string; fn: string; args: string };
/** `until`: when it's due for the others. */
export type DirectJob = Job & { until: number };
/** Its key in runningJobs. Not its id: if writes had to wait long, this instance may have claimed it as well, and that run has a slot of its own. */
const slotOf = (id: string) => `direct ${id}`;
/** A job that loses the connection to the database this often fails: it may be the reason. */
const MAX_CUTS = 5;
type Kind = "mutation" | "other";
/** When the next job is due. `only`: the functions to take it from, while the other kind's slots are taken. */
type Next = { at: number; only?: { kind: Kind; fns: { fn: string; at: number }[] } };

/** `id IN (…)`, for one statement instead of one per job: each is a round trip to a database elsewhere. */
function withIds(ids: string[]) {
  // The last id again up to a power of two, so that there are only a few different statements to prepare.
  const params = [...ids];
  while (params.length & (params.length - 1)) params.push(ids.at(-1)!);
  return { where: `id IN (${params.map(() => "?").join(", ")})`, params };
}

export class Scheduler {
  /** How often a shared database is checked for missed work, and how long a job's claim lasts without being renewed. */
  static heartbeatMs = 30_000;
  static jobLeaseMs = 150_000;
  /** A job that its own instance runs without claiming it (see reserve) is due this much later for everybody else, should that instance not get to it. */
  static headStartMs = 1000;
  /** Nor is a job run so if its function's last one kept the thread busy longer (its share, next to other jobs): instances share those, and calls go in between. */
  static lightMs = 10;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private readonly runningJobs = new Map<string, Kind>();
  private claiming = false;
  /** Jobs that ended and wait for the writer to be marked, by their error (null: done). */
  private readonly ending = new Map<string | null, { ids: string[]; marked: Promise<void> }>();
  /** How often jobs that are to run again have lost the connection. Each instance counts for itself, and from 0 after a restart. */
  private readonly cuts = new Map<string, number>();
  /** Pokes so far, and the latest one whose answer set the timer: an older answer that arrives later is out of date. */
  private pokes = 0;
  private answered = 0;
  private poking = false;
  private stopped = false;
  private draining = false;
  /** Until when no mutation is due in the queue, as far as this instance knows. Lookups up to `clearAfter` can't tell. */
  private clearUntil = 0;
  private clearAfter = 0;
  /** Whether each function's next job has to be claimed, by how the last one went. */
  private readonly claims = new Map<string, boolean | "always">();

  constructor(private readonly runtime: Runtime) {}

  /**
   * Whether this instance is running jobs, or taking some right now. Those are marked as its own
   * by the time it knows: if it stopped before they ran, others would leave them to it until their
   * lease ran out.
   */
  get busy() {
    return this.claiming || this.runningJobs.size > 0;
  }

  private kindOf(fn: string): Kind {
    return this.runtime.functions.get(fn)?.type === "mutation" ? "mutation" : "other";
  }

  /** Free slots for jobs of this kind. */
  private room(kind: Kind) {
    let n = MAX_RUNNING_JOBS;
    for (const k of this.runningJobs.values()) if (k === kind) n--;
    return n;
  }

  /**
   * Takes back interrupted jobs and arms the timer. With a shared database it also checks every
   * `heartbeatMs` for work other instances left; `onHeartbeat` runs then too.
   */
  async start(onHeartbeat?: () => void) {
    const { runtime } = this;
    await this.recoverInterrupted();
    this.poke();
    // With a shared database, pick up jobs left by instances that went away.
    if (runtime.driver.shared) {
      await this.renewLeases();
      this.heartbeat = setInterval(() => {
        void this.renewLeases()
          .then(() => this.recoverInterrupted())
          .then(() => this.poke());
        onHeartbeat?.();
      }, Scheduler.heartbeatMs);
    }
  }

  /** Sets the timer for the next pending job there is a slot for. Call it whenever a job may have been added or changed. */
  poke() {
    if (this.poking) return;
    this.poking = true;
    // Jobs marked in one transaction end at the same moment: one lookup is enough for all of them.
    void Promise.resolve().then(() => {
      this.poking = false;
      this.lookForNext();
    });
  }

  private lookForNext() {
    if (this.stopped || this.draining) return;
    // Every slot is taken: a finishing job pokes the scheduler again.
    if (!this.room("mutation") && !this.room("other")) return this.unclear();
    const poke = ++this.pokes;
    void this.runtime
      // While mutations have no slot, it doesn't look for them.
      .withReader(async (tx) => ({ looks: this.room("mutation") > 0, next: await this.next(tx) }))
      .then(({ looks, next }) => {
        if (this.stopped || poke < this.answered) return;
        this.answered = poke;
        this.clearUntil = looks && poke > this.clearAfter ? (next?.at ?? Infinity) : 0;
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        if (!next) return;
        const delay = Math.min(Math.max(0, next.at - Date.now()), 2 ** 31 - 1);
        this.timer = setTimeout(() => void this.runDue(next.only), delay);
      })
      .catch((err) => this.logError(err));
  }

  private async next(tx: Exec): Promise<Next | null> {
    const kinds = (["mutation", "other"] as const).filter((kind) => this.room(kind) > 0);
    if (kinds.length !== 1) {
      const next = await tx.get("SELECT MIN(run_at) AS at FROM _scheduled WHERE state = 'pending'");
      return next?.at === null || next?.at === undefined ? null : { at: Number(next.at) };
    }
    // The other kind's jobs have to wait, and there may be any number of them due before the next one of this kind.
    const kind = kinds[0]!;
    const fns = await this.pendingOf(tx, kind);
    return fns.length ? { at: fns[0]!.at, only: { kind, fns } } : null;
  }

  /** The functions of this kind that have pending jobs, the one with the earliest job first. */
  private async pendingOf(tx: Exec, kind: Kind) {
    const fns = (await this.runtime.driver.dialect.pendingFunctions(tx)).map((f) => ({ fn: f.fn, at: Number(f.at) })).filter((f) => this.kindOf(f.fn) === kind);
    return fns.sort((a, b) => a.at - b.at);
  }

  /**
   * On Postgres, finding and claiming a job takes several trips to the database. A mutation that schedules a job that's due
   * asks for a slot here instead: with one, this instance runs the job as soon as that mutation is saved (runDirect), and
   * it's `pending` until its own transaction marks it done. Its run_at gives it a head start: if this instance goes away
   * first, the others, which hear of it like of any job, find it due a moment later.
   *
   * Null when it has to wait its turn in the queue: there's no free slot, others are waiting, or it may take long.
   */
  reserve(id: string, fn: string, args: string): DirectJob | null {
    const { driver, functions } = this.runtime;
    if (!driver.directJobs || this.kindOf(fn) !== "mutation") return null;
    const claim = this.claims.get(fn) ?? (functions.get(fn)!.expectedMs ?? 0) > QUICK_MS;
    if (claim || this.stopped || this.draining || !this.room("mutation") || Date.now() >= this.clearUntil) return null;
    this.runningJobs.set(slotOf(id), "mutation");
    return { id, fn, args, until: Date.now() + Scheduler.headStartMs };
  }

  /** A job that's due goes into the queue. If it's a mutation, those after it don't overtake it. */
  queued(fn: string): boolean {
    if (this.kindOf(fn) !== "mutation") return false;
    this.unclear();
    return true;
  }

  /** Something may be due in the queue, whatever lookups say that have begun already. */
  unclear() {
    this.clearUntil = 0;
    this.clearAfter = this.pokes;
  }

  /** Gives back the slots of jobs that weren't saved, or that it's too late for. */
  release(jobs: DirectJob[]) {
    for (const job of jobs) this.runningJobs.delete(slotOf(job.id));
    if (jobs.length) this.poke(); // others may wait for a slot
  }

  /** Runs jobs with a slot from reserve(), now that they're saved. Also while draining: that waits for them. */
  runDirect(jobs: DirectJob[]) {
    for (const job of jobs) {
      // Saving took long, so the others will claim it any moment, or have. Or a deploy has replaced the function by an action.
      if (this.stopped || job.until - Date.now() < Scheduler.headStartMs / 2 || this.kindOf(job.fn) !== "mutation") {
        this.release([job]);
        continue;
      }
      void this.runJob(job, "pending").finally(() => {
        this.runningJobs.delete(slotOf(job.id));
        this.poke();
      });
    }
  }

  /** Before a shutdown: starts no more jobs. The ones already running finish on their own (see `busy`). */
  drain() {
    this.draining = true;
    if (this.timer) clearTimeout(this.timer);
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.heartbeat) clearInterval(this.heartbeat);
  }

  /** What is being deleted right now. */
  private readonly forgetting = new Set<string>();

  /** Deletes old jobs that finished, failed or were canceled. Resolves to how many. */
  forgetOld(now = Date.now()): Promise<number> {
    return this.forget("old jobs", ["done", "failed", "canceled"].map((state) => [{ sql: FORGET_SQL, params: [state, now - KEEP_FINISHED_MS] }]));
  }

  /**
   * Deletes everything these statements find, one group of them after another: a few rows at a time
   * with pauses in between, so that nothing waits for all of them, however many there are. Never
   * fails; resolves to how many it deleted, or to 0 at once while it's already at `what`.
   * Instances that share a database may all do this at once: each row goes once.
   */
  async forget(what: string, groups: Forget[][]): Promise<number> {
    if (this.forgetting.has(what)) return 0;
    this.forgetting.add(what);
    let forgotten = 0;
    try {
      for (let left of groups) {
        while (!this.stopped && !this.draining) {
          let started = 0;
          const deleted = await this.runtime.withWriter(async (tx) => {
            started = performance.now();
            const counts: number[] = [];
            // Not all at once: a deadlock makes MySQL undo the transaction, and those already sent would run outside of it.
            for (const { sql, params } of left) counts.push((await tx.run(sql, [...params, FORGET_ROWS])).changes);
            return counts;
          });
          for (const changes of deleted) forgotten += changes;
          left = left.filter((_, i) => deleted[i]! >= FORGET_ROWS);
          if (!left.length) break;
          await Bun.sleep(Math.max(5, performance.now() - started)); // everything else gets at least half the time
        }
      }
    } catch (err) {
      // On a shared database mostly because another instance is deleting the same ones.
      if (!this.stopped) this.runtime.log.warn(`Couldn't delete ${what}, will try again later: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.forgetting.delete(what);
    }
    return forgotten;
  }

  private logError(err: unknown) {
    this.runtime.logFailure("Scheduler", err);
  }

  /**
   * On a shared database a job belongs to the instance that claimed it, and that instance may be
   * gone. So a claim is a lease: the instance running a job renews it on every heartbeat, and a
   * job whose lease ran out goes back in the queue for any instance to take.
   *
   * The lease is kept in the job's `error` column while it runs (nothing else uses it then), which
   * needs no change to the table: instances of an older onebase leave it empty, and their jobs
   * are never taken from them.
   */
  private async renewLeases() {
    if (this.stopped) return;
    const now = Date.now();
    try {
      const reclaimed = await this.runtime.withWriter(async (tx) => {
        if (this.runningJobs.size) {
          const { where, params } = withIds([...this.runningJobs.keys()]);
          await tx.run(`UPDATE ${BY_ID} _scheduled SET error = ? WHERE ${where} AND LOWER(state) = 'running'`, [leaseMark(now), ...params]);
        }
        const { changes } = await tx.run(
          "UPDATE _scheduled SET state = 'pending', error = NULL WHERE state = 'running' AND error LIKE 'lease:%' AND error < ?",
          [leaseMark(now - Scheduler.jobLeaseMs)],
        );
        return changes;
      });
      if (reclaimed) this.runtime.log.warn(`${reclaimed} scheduled job(s) were left running by an instance that went away. They will run again.`);
    } catch (err) {
      this.logError(err);
    }
  }

  /**
   * Jobs left `running` by a process that died mid-job (a crash, SIGKILL, a lost machine) go back
   * to pending and run again (docs/scheduling.md): a migration's or workflow's next step continues
   * on its own. A mutation job never committed (it's marked done in its own transaction), so it
   * still runs exactly once; an action may run a second time, as documented.
   *
   * With a database only this process uses, every running job at startup is such a leftover. With
   * a shared one, a job with a lease is left to renewLeases(). One without (claimed by an older
   * onebase) counts as abandoned once it was claimed (run_at is set to the claim time) longer ago
   * than its time limit allows, plus a minute.
   */
  async recoverInterrupted(now = Date.now()) {
    if (this.stopped) return;
    const { runtime } = this;
    const shared = runtime.driver.shared;
    const limitOf = (ms: number) => (ms > 0 ? ms : 60 * 60_000) + 60_000;
    const cutoff = (type: string | undefined) => (!shared ? Infinity : now - limitOf(type === "mutation" ? runtime.timeLimits.mutationMs : runtime.timeLimits.actionMs));
    try {
      const recovered = await runtime.withWriter(async (tx) => {
        const jobs = (await tx.all("SELECT id, fn, run_at, error FROM _scheduled WHERE state = 'running'")) as { id: string; fn: string; run_at: number; error: string | null }[];
        let n = 0;
        for (const job of jobs) {
          // On a shared database a leased job is alive while its lease is renewed: renewLeases decides.
          if (shared && String(job.error ?? "").startsWith("lease:")) continue;
          const type = runtime.functions.get(job.fn)?.type;
          if (Number(job.run_at) >= cutoff(type)) continue;
          n += (await tx.run("UPDATE _scheduled SET state = 'pending', run_at = ?, error = NULL WHERE id = ? AND state = 'running'", [now, job.id])).changes;
        }
        return n;
      });
      if (recovered) runtime.log.info(`Scheduler: recovered ${recovered} job(s) interrupted by a stopped server.`);
    } catch (err) {
      this.logError(err);
    }
  }

  /** The jobs due first, at most `limit`. */
  private async due(tx: Exec, limit: number, only: Next["only"]): Promise<Job[]> {
    const now = Date.now();
    if (!only) return (await tx.all(`SELECT ${BY_TIME} id, fn, args FROM _scheduled WHERE state = 'pending' AND run_at <= ? ORDER BY run_at LIMIT ?`, [now, limit])) as Job[];
    // The first `limit` jobs are jobs of the `limit` functions whose first job is due earliest.
    const fns = only.fns.filter((f) => f.at <= now).slice(0, limit);
    if (!fns.length) return [];
    // What's due is picked from each function's first jobs: with run_at in the inner condition, a planner could use the index by time.
    const { pendingByFn } = this.runtime.driver.dialect;
    const ofOne = `SELECT * FROM (SELECT ${BY_FUNCTION} id, fn, args, run_at FROM _scheduled WHERE ${pendingByFn} AND fn = ? ORDER BY run_at LIMIT ?) AS j WHERE run_at <= ?`;
    return (await tx.all(`${fns.map(() => ofOne).join(" UNION ALL ")} ORDER BY run_at LIMIT ?`, [...fns.flatMap((f) => [f.fn, limit, now]), limit])) as Job[];
  }

  private async runDue(only: Next["only"]) {
    // One claim at a time, each ending with a poke: two at once would both take the same free slots.
    if (this.claiming || this.draining) return;
    if (!this.room("mutation") && !this.room("other")) return;
    this.claiming = true;
    const shared = this.runtime.driver.shared;
    let claim: { jobs: Job[]; by: string } | undefined;
    const due = await this.runtime
      .withWriter(async (tx) => {
        // Counted again here: more slots may have come free while this waited its turn to write.
        const room = { mutation: this.room("mutation"), other: this.room("other") };
        const limit = only ? room[only.kind] : Math.max(room.mutation, room.other);
        const due = await this.due(tx, limit, only);
        // More may be due than these. Mutations don't wait for the actions that are ahead of them.
        const mutations = due.filter((job) => this.kindOf(job.fn) === "mutation").length;
        if (!only && due.length === limit && mutations < room.mutation) {
          const taken = new Set(due.map((job) => job.id));
          const fns = await this.pendingOf(tx, "mutation");
          for (const job of await this.due(tx, room.mutation, { kind: "mutation", fns })) if (!taken.has(job.id)) due.push(job);
        }
        // Those there's no slot for stay in the queue: the lookup after this one looks past them.
        const jobs = due.filter((job) => room[this.kindOf(job.fn)]-- > 0);
        if (!jobs.length) return jobs;
        // run_at becomes the claim time (recoverInterrupted); on a shared database the claim is also a lease (renewLeases).
        const now = Date.now();
        claim = { jobs, by: crypto.randomUUID() };
        const { where, params } = withIds(jobs.map((job) => job.id));
        const { changes } = await tx.run(`UPDATE ${BY_ID} _scheduled SET state = 'running', run_at = ?, error = ? WHERE ${where} AND LOWER(state) = 'pending'`, [
          now,
          shared ? `${leaseMark(now)}:${claim.by}` : null,
          ...params,
        ]);
        // No two runs (or instances) take the same job: had another one taken any of these since they were read, the
        // database would have refused this transaction. Should it not, take none of them.
        if (changes !== jobs.length) throw new Error(`Claimed ${changes} of ${jobs.length} scheduled jobs`);
        return jobs;
      })
      .catch((err) => {
        this.logError(err);
        return claim && connectionLost(err) ? this.claimedAnyway(claim).catch(() => []) : [];
      });
    this.claiming = false;
    // Jobs run on their own, so a slow or stuck one never holds up the jobs due after it.
    for (const job of due) {
      this.runningJobs.set(job.id, this.kindOf(job.fn));
      void this.runJob(job).finally(() => {
        this.runningJobs.delete(job.id);
        this.poke();
      });
    }
    this.poke();
  }

  /**
   * Marks a job done, or failed with `error`. Jobs that end the same way while the writer is busy share
   * one transaction: many actions often end together, and other writes would wait for each of them.
   */
  private end(id: string, error: string | null): Promise<void> {
    let group = this.ending.get(error);
    if (!group) {
      const ids: string[] = [];
      const close = () => void (this.ending.get(error)?.ids === ids && this.ending.delete(error));
      const mark = async (tx: Exec) => {
        close();
        const { where, params } = withIds(ids);
        // One that failed may have been saved all the same: its answer was lost with the connection, say.
        const unsaved = error === null ? "" : " AND LOWER(state) <> 'done'";
        await tx.run(`UPDATE ${BY_ID} _scheduled SET state = ?, error = ? WHERE ${where}${unsaved}`, [error === null ? "done" : "failed", error, ...params]);
      };
      group = { ids, marked: Promise.resolve().then(() => this.runtime.withWriter(mark)).finally(close) };
      this.ending.set(error, group);
    }
    group.ids.push(id);
    return group.marked;
  }

  /**
   * The connection was lost while jobs were claimed. Returns those of them that this instance has all the same, going by the id
   * that only this claim has: nobody else would run them until their lease runs out. That starts anew, as this may have taken long.
   */
  private claimedAnyway({ jobs, by }: { jobs: Job[]; by: string }): Promise<Job[]> {
    const { where, params } = withIds(jobs.map((job) => job.id));
    return this.untilSaved(() =>
      this.runtime.withWriter(async (tx) => {
        const mark = `${leaseMark(Date.now())}:${by}`;
        // It writes to all of them, so that it waits for the claim, should that still go on.
        await tx.run(`UPDATE ${BY_ID} _scheduled SET error = CASE WHEN error LIKE ? THEN ? ELSE error END WHERE ${where}`, [`lease:%:${by}`, mark, ...params]);
        const mine = new Set((await tx.all(`SELECT ${BY_ID} id FROM _scheduled WHERE ${where} AND error = ?`, [...params, mark])).map((row) => row.id));
        return jobs.filter((job) => mine.has(job.id));
      }),
    );
  }

  /** Saves how a claimed job went, say, however long the database is away. Meanwhile the job keeps its slot, and is this instance's. */
  private async untilSaved<T>(save: () => Promise<T>): Promise<T> {
    for (let wait = 50; ; wait = Math.min(wait * 2, 5000)) {
      try {
        return await save();
      } catch (err) {
        if (this.stopped || !connectionLost(err)) throw err;
        await Bun.sleep(wait);
      }
    }
  }

  /**
   * The connection was lost while a claimed mutation ran. Whether it was saved, the database knows: then it's `done`. Otherwise
   * it's still `running`, nothing of it was saved, and it goes back into the queue: at once, later each time after that.
   * Should this instance stop before that's saved, the job's lease runs out (renewLeases).
   */
  private async runAgain({ id, fn }: Job, cuts: number) {
    this.cuts.set(id, cuts);
    const { changes } = await this.untilSaved(() =>
      this.runtime.withWriter((tx) => tx.run("UPDATE _scheduled SET state = 'pending', run_at = ?, error = NULL WHERE id = ? AND state = 'running'", [Date.now() + (cuts - 1) * 500, id])),
    );
    if (!changes) return void this.cuts.delete(id);
    this.runtime.log.warn(`Scheduled ${fn} lost its connection to the database before it was saved. It runs again.`);
  }

  /** `from`: what the job is until it's done. Actions are always claimed (`running`) first. */
  private async runJob(job: Job, from: "running" | "pending" = "running") {
    const { runtime } = this;
    const [started, began] = [Date.now(), performance.now()];
    const cpu = runtime.driver.directJobs ? process.threadCpuUsage() : undefined;
    let lost = false;
    let atomic = false;
    try {
      const args = JSON.parse(job.args);
      const fn = runtime.functions.get(job.fn);
      if (fn?.type === "mutation") {
        atomic = true;
        // Exactly once: the job is marked done in the mutation's own transaction. If this process was paused until its lease
        // ran out (renewLeases), another instance has the job or has run it, and nothing of this run is saved.
        const inTransaction = async (tx: Exec) => {
          const mark =
            from === "running"
              ? tx.run("UPDATE _scheduled SET state = 'done', error = NULL WHERE id = ? AND state = 'running'", [job.id])
              : tx.run("UPDATE _scheduled SET state = 'done', error = NULL, run_at = ? WHERE id = ? AND state = 'pending'", [started, job.id]);
          lost = !(await mark).changes;
          if (lost) throw new Error("Another server took this job.");
        };
        await runtime.runMutation(job.fn, args, { allowInternal: true, source: "scheduler", settle: "none", inTransaction });
        this.cuts.delete(job.id);
      } else {
        await runtime.call(job.fn, args, { allowInternal: true, source: "scheduler" });
        await this.untilSaved(() => this.end(job.id, null));
      }
    } catch (err) {
      if (lost && from === "running") return;
      if (this.stopped) return; // cut off by the shutdown: it stays `running`, so it runs again (recoverInterrupted)
      const message = err instanceof Error ? err.message : String(err);
      if (from === "pending") return await this.endDirect(job, lost ? null : message, err);
      const cuts = (this.cuts.get(job.id) ?? 0) + 1;
      // Not an action: nobody knows how far it got.
      if (atomic && connectionLost(err) && cuts < MAX_CUTS) return await this.runAgain(job, cuts).catch((err) => this.logError(err));
      this.cuts.delete(job.id);
      runtime.logFailure(`Scheduled ${job.fn} failed`, err);
      await this.untilSaved(() => this.end(job.id, message)).catch(() => {});
    } finally {
      if (cpu && this.claims.get(job.fn) !== "always") {
        const { user, system } = process.threadCpuUsage(cpu); // in microseconds
        this.claims.set(job.fn, performance.now() - began > QUICK_MS || (user + system) / this.runningJobs.size > Scheduler.lightMs * 1000);
      }
    }
  }

  /** A job that ran without a claim, and nothing of it was saved. `error`: null if the job was no longer `pending` at its end. */
  private async endDirect(job: Job, error: string | null, err: unknown) {
    const { runtime } = this;
    const now = Date.now();
    if (error === null) {
      // Another instance has it, or somebody canceled it. If it's still there, that was the job itself, which can do nothing to
      // one that's running: so its function's jobs are claimed from now on.
      const again = await runtime.withWriter((tx) => tx.run("UPDATE _scheduled SET run_at = ? WHERE id = ? AND state = 'pending'", [now, job.id])).catch(() => null);
      if (again?.changes) this.claims.set(job.fn, "always");
    } else if (connectionLost(err)) {
      // Not the job's fault, and nothing of it was saved if it's still there: it goes into the queue, now rather than when it's due for the others.
      await runtime.withWriter((tx) => tx.run("UPDATE _scheduled SET run_at = ? WHERE id = ? AND state = 'pending'", [now, job.id])).catch(() => {});
    } else {
      runtime.logFailure(`Scheduled ${job.fn} failed`, err);
      await runtime.withWriter((tx) => tx.run("UPDATE _scheduled SET state = 'failed', run_at = ?, error = ? WHERE id = ? AND state = 'pending'", [now, error, job.id])).catch(() => {});
    }
  }
}
