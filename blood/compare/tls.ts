// Encrypted connections to Postgres: for every sslmode, channel_binding and kind of certificate, this server's own client has to connect or
// refuse where the system's libpq does (libpq.ts). So for the other settings, variables and files that say how to connect. Then what can go wrong on the way, large and many
// answers, cancelling, and a database that restarts. About three minutes. Needs Docker with pgvector/pgvector:pg17, openssl and libpq.so.5:
//   bun blood/js/build.ts compare/postgres /tmp/postgres.js
//   BLOOD_SERVER=... BLOOD_APP=/tmp/postgres.js bun compare/tls.ts [first port, 4400] [one part of it: certificates, settings, more, binding, way or work]
// It starts the database in a container of its own, with a password and certificates made up for this run, and removes it afterwards.
import { $, SQL } from "bun";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect as connectPlain, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as connectTls, createServer as createTlsServer } from "node:tls";

const FIRST = Number(process.argv[2] ?? 4400);
const NAME = `tls-test-${FIRST}`; // so that its parts can run next to each other
const part = (name: string) => !process.argv[3] || process.argv[3] === name;
const binary = process.env.BLOOD_SERVER!;
const app = process.env.BLOOD_APP!;
if (!binary || !app) throw new Error("Set BLOOD_SERVER and BLOOD_APP.");
let good = 0;
let bad = 0;
const say = (fine: boolean, ...what: unknown[]) => {
  if (fine) good++;
  else bad++;
  if (!fine || process.env.VERBOSE) console.log(fine ? "ok  " : "BAD ", ...what);
};

// ---------- The database and its certificates ----------

const folder = mkdtempSync(join(tmpdir(), "compare-tls-"));
const at = (name: string) => join(folder, name);
const password: string = crypto.randomUUID();
if ((await $`docker ps -aq --filter name=^${NAME}$`.text()).trim()) throw new Error(`There is a container named ${NAME} already.`);
const running = new Set<Bun.Subprocess>();
const done = async (code: number): Promise<never> => {
  for (const p of running) p.kill("SIGKILL");
  await $`docker rm -fv ${NAME}`.quiet().nothrow();
  rmSync(folder, { recursive: true, force: true });
  process.exit(code);
};
process.on("SIGINT", () => void done(1));
process.on("SIGTERM", () => void done(1));
process.on("uncaughtException", (err) => (console.error(err), void done(1)));
process.on("unhandledRejection", (err) => (console.error(err), void done(1)));

async function authority(name: string) {
  await $`openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj /CN=${name} -keyout ${at(`${name}.key`)} -out ${at(`${name}.crt`)}`.quiet();
}
/** `names`: as in subjectAltName, or nothing for a certificate that only has a subject. */
async function certificate(name: string, by: string, subject: string, names: string, expired = false) {
  await $`openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=${subject} -keyout ${at(`${name}.key`)} -out ${at(`${name}.csr`)}`.quiet();
  writeFileSync(at(`${name}.txt`), `basicConstraints=CA:FALSE\n${names ? `subjectAltName=${names}\n` : ""}`);
  // `openssl ca` is the one that every version lets say when it ends.
  const own = at(`${by}-${name}`);
  mkdirSync(own);
  writeFileSync(join(own, "index"), "");
  writeFileSync(join(own, "ca"), `[ca]\ndefault_ca=x\n[x]\ndatabase=${own}/index\nnew_certs_dir=${own}\nrand_serial=yes\ndefault_md=sha256\npolicy=p\n[p]\ncommonName=supplied\n`);
  const end = expired ? "20200201000000Z" : "20400101000000Z";
  await $`openssl ca -batch -notext -config ${join(own, "ca")} -cert ${at(`${by}.crt`)} -keyfile ${at(`${by}.key`)} -in ${at(`${name}.csr`)} -out ${at(`${name}.crt`)} -extfile ${at(`${name}.txt`)} -startdate 20200101000000Z -enddate ${end}`.quiet();
}
await Promise.all([authority("ca"), authority("other")]);
const here = "DNS:localhost,IP:127.0.0.1,IP:::1";
await Promise.all([
  certificate("right", "ca", "db", here),
  certificate("wrong-name", "ca", "db", "DNS:db.example,IP:10.0.0.1"),
  certificate("expired", "ca", "db", here, true),
  certificate("not-ours", "other", "db", here),
  certificate("only-subject", "ca", "localhost", ""),
  certificate("address-as-subject", "ca", "127.0.0.1", "DNS:db.example"),
  certificate("address-as-name", "ca", "db", "DNS:127.0.0.1"),
  certificate("name-but-not-subject", "ca", "localhost", "DNS:db.example"),
  certificate("client", "ca", "postgres", ""),
]);

/** Where another server listens that follows the first, and the folder that both have their sockets in. */
const STANDBY = FIRST + 4;
const sockets = at("sockets");
mkdirSync(sockets);
chmodSync(sockets, 0o777);
await $`docker run -d --pull never --name ${NAME} -e POSTGRES_PASSWORD=${password} -p 127.0.0.1:${FIRST}:5432 -p 127.0.0.1:${STANDBY}:5433 -v ${sockets}:/sockets pgvector/pgvector:pg17 -c max_connections=300 -c unix_socket_directories=/var/run/postgresql,/sockets`.quiet();
const psql = async (sql: string, inside = 5432) => (await $`docker exec ${NAME} psql -h 127.0.0.1 -p ${inside} -U postgres -v ON_ERROR_STOP=1 -Atc ${sql}`.quiet()).stdout.toString().trim();
const up = async () => {
  for (let i = 0; i < 100; i++) {
    if (await psql("select 1").then(() => true, () => false)) return;
    await Bun.sleep(200);
  }
  throw new Error("The database didn't start.");
};
await up();
const inside = (command: string, input: string) => $`docker exec -i -u postgres ${NAME} sh -c ${command} < ${Buffer.from(input)}`.quiet();
const DATA = "/var/lib/postgresql/data";
for (const name of ["right", "wrong-name", "expired", "not-ours", "only-subject", "address-as-subject", "address-as-name", "name-but-not-subject"])
  for (const end of ["key", "crt"]) await inside(`umask 077; cat > ${DATA}/${name}.${end}`, readFileSync(at(`${name}.${end}`), "utf8"));
await inside(`umask 077; cat > ${DATA}/ca.crt`, readFileSync(at("ca.crt"), "utf8"));

/** What the server shows, or "off" if it doesn't encrypt; and who may come in how. */
async function serve(shows: string, rules = "host all all all scram-sha-256", versions = "", local = "trust") {
  const lines = shows === "off" ? "ssl = off" : `ssl = on\nssl_cert_file = '${shows}.crt'\nssl_key_file = '${shows}.key'\nssl_ca_file = 'ca.crt'\n${versions}`;
  const mark = `m${crypto.randomUUID().slice(0, 8)}`;
  await inside(`cat > ${DATA}/postgresql.auto.conf`, `${lines}\ncluster_name = 'x'\nx.mark = '${mark}'\n`);
  await inside(`cat > ${DATA}/pg_hba.conf`, `local all all ${local}\nlocal replication all trust\nhost all all 127.0.0.1/32 trust\n${rules}\n`);
  await psql("select pg_reload_conf()");
  for (let i = 0; i < 50; i++) {
    if ((await psql("show x.mark").catch(() => "")) === mark) return;
    await Bun.sleep(50);
  }
  throw new Error("The database didn't take its new settings.");
}

// ---------- The servers ----------

const PQ = "libpq";
type Client = "direct" | typeof PQ;
type Attempt = { connects: boolean; said: string; ms: number; url: string; ssl: string; at: string; pid: number; stop(): Promise<void> };
let next = FIRST + 10;
let follows = false;
/** Home folders: with nothing in them, and with the root certificate or one of our own where libpq looks for it. */
const bare = at("bare");
const homely = at("homely");
const personal = at("personal");
mkdirSync(bare);
for (const home of [homely, personal]) mkdirSync(join(home, ".postgresql"), { recursive: true });
writeFileSync(join(homely, ".postgresql", "root.crt"), readFileSync(at("ca.crt")));
for (const end of ["crt", "key"]) writeFileSync(join(personal, ".postgresql", `postgresql.${end}`), readFileSync(at(`client.${end}`)), { mode: 0o600 });

let count = 0;
/** Starts a server and waits until it answers or gives up. */
async function attempt(client: Client, settings: string, { host = "127.0.0.1", port = FIRST, home = bare, secret = password, user = "postgres", env = {} as Record<string, string>, look = true, address = undefined as string | undefined } = {}): Promise<Attempt> {
  const listen = next++;
  if (next > FIRST + 95) next = FIRST + 10;
  const name = `a${++count}`;
  const url = address?.replace("NAME", name) ?? `postgres://${user}:${secret}@${host}:${port}/postgres?application_name=${name}${settings ? `&${settings}` : ""}`;
  const from = performance.now();
  if (client === PQ) {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "libpq.ts"), url], { env: { ...process.env, HOME: home, ...env }, stdout: "pipe", stderr: "inherit" });
    running.add(proc);
    const said = JSON.parse(await new Response(proc.stdout).text());
    running.delete(proc);
    return { said: "", ssl: "", at: "", ...said, ms: performance.now() - from, url: "", pid: 0, stop: async () => {} };
  }
  const proc = Bun.spawn([binary, app, String(listen), url], {
    env: { ...process.env, HOME: home, ONEBASE_DATA: at(name), ...env },
    stdout: "ignore",
    stderr: "pipe",
  });
  running.add(proc);
  const text = new Response(proc.stderr).text();
  const stop = async () => {
    proc.kill();
    await proc.exited;
    running.delete(proc);
  };
  const local = `http://127.0.0.1:${listen}`;
  while (proc.exitCode === null && performance.now() - from < 30_000) {
    if (await fetch(`${local}/api/health`).then((r) => r.ok, () => false)) {
      const ms = performance.now() - from;
      const ssl = look ? await psql(`select string_agg(distinct s.ssl::text, ' ') from pg_stat_ssl s join pg_stat_activity a using (pid) where a.application_name = '${name}'`) : "";
      // A server that follows shows its own connections only.
      const where = look ? (await Promise.all([5432, ...(follows ? [5433] : [])].map((port) => psql(`select distinct '${port} ' || usename || ' ' || datname from pg_stat_activity where application_name = '${name}'`, port)))).filter(Boolean).join(", ") : "";
      return { connects: true, said: "", ms, url: local, ssl, at: where, pid: proc.pid, stop };
    }
    await Bun.sleep(10);
  }
  await stop();
  return { connects: false, said: (await text).trim(), ms: performance.now() - from, url: local, ssl: "", at: "", pid: 0, stop };
}

const outcome = (a: Attempt) => (a.connects ? `connects, ${a.ssl === "true" ? "encrypted" : a.ssl === "false" ? "in the clear" : `ssl=${a.ssl}`}` : "refuses");
const look = (options: { look?: boolean }) => options.look !== false;
/** Both clients in one situation: whether they connect, how, and to what. */
async function same(what: string, settings: string, options: Parameters<typeof attempt>[2] = {}) {
  const [direct, pq] = await Promise.all([attempt("direct", settings, options), attempt(PQ, settings, options)]);
  say(outcome(direct) === outcome(pq) && (!look(options) || direct.at === pq.at), `${what}, ${settings || "no settings"}: ${outcome(direct)}${direct.said ? ` (${direct.said.split("\n").at(-1)})` : ""}${outcome(direct) === outcome(pq) ? (direct.at === pq.at ? "" : ` / ${direct.at}, libpq ${pq.at}`) : ` / libpq ${outcome(pq)}${pq.said ? ` (${pq.said.split("\n").at(-1)})` : ""}`}`);
  await direct.stop();
  return outcome(direct);
}

type Answer = { value: any } | { error: string };
async function call(s: Attempt, name: string, args: unknown = {}, ms = 60_000): Promise<Answer> {
  try {
    const res = await fetch(`${s.url}/api/run`, { method: "POST", body: JSON.stringify({ path: `hard:${name}`, args }), signal: AbortSignal.timeout(ms) });
    const body: any = await res.json();
    return body.status === "success" ? { value: body.value } : { error: body.errorMessage };
  } catch (err) {
    return { error: (err as Error).name };
  }
}
// The tables have to be there: servers that make them at the same moment are another test's business.
await serve("off");
await (await attempt("direct", "sslmode=disable")).stop();

// ---------- Every mode with every certificate ----------

const seen: Record<string, number> = {};
if (part("certificates")) {
const MODES = ["", "disable", "allow", "prefer", "require", "verify-ca", "verify-full"];
for (const shows of ["off", "right", "wrong-name", "expired", "not-ours"]) {
  await serve(shows);
  const cases = MODES.flatMap((mode) => [["", bare], [`sslrootcert=${at("ca.crt")}`, bare], ["", homely]].map(([root, home]) => ({ settings: [mode && `sslmode=${mode}`, root].filter(Boolean).join("&"), home: home! })));
  while (cases.length)
    for (const result of await Promise.all(cases.splice(0, 7).map((c) => same(`certificate: ${shows}, ${c.home === homely ? "with" : "without"} a root.crt`, c.settings, { home: c.home })))) seen[result] = (seen[result] ?? 0) + 1;
}
// Certificates that say in odd ways who they're for.
for (const shows of ["only-subject", "address-as-subject", "address-as-name", "name-but-not-subject", "right", "wrong-name"]) {
  await serve(shows);
  await Promise.all(["localhost", "127.0.0.1"].map((host) => same(`certificate: ${shows}, for ${host}`, `sslmode=verify-full&sslrootcert=${at("ca.crt")}`, { host })));
}
}

// ---------- Settings, and what the database asks for ----------

await psql(`set password_encryption = 'md5'; create user old password '${password}'; alter user old superuser`);
if (part("settings")) {
await serve("right");
const system = { SSL_CERT_FILE: at("ca.crt") };
await Promise.all([
  same("the system's certificates", "sslrootcert=system", { env: system }),
  same("the system's certificates, without this one", "sslrootcert=system"),
  same("the system's certificates", "sslrootcert=system&sslmode=verify-full", { env: system, host: "localhost" }),
  same("too weak a mode for the system's certificates", "sslrootcert=system&sslmode=require", { env: system }),
  same("a root certificate that isn't there", `sslmode=require&sslrootcert=${at("nothing")}`),
  same("a root certificate that isn't there", `sslmode=verify-ca&sslrootcert=${at("nothing")}`),
  same("a root certificate that isn't one", `sslmode=require&sslrootcert=${at("right.key")}`),
  same("a root certificate that isn't one", `sslmode=prefer&sslrootcert=${at("right.key")}`),
]);
await Promise.all([
  same("as Java's driver has it", "ssl=true"),
  same("a mode that doesn't exist", "sslmode=always"),
  same("the wrong password", "sslmode=require", { secret: "wrong" }),
  same("the wrong password", "", { secret: "wrong" }),
  same("a certificate of one's own", `sslmode=require&sslcert=${at("client.crt")}&sslkey=${at("client.key")}`),
]);
await serve("right", "hostssl all all all scram-sha-256");
await Promise.all(["", "sslmode=disable", "sslmode=allow", "sslmode=require"].map((s) => same("only encrypted", s)));
await serve("right", "hostnossl all all all scram-sha-256");
await Promise.all(["", "sslmode=allow", "sslmode=require"].map((s) => same("only unencrypted", s)));
for (const way of ["md5", "password"]) {
  await serve("right", `host all all all ${way}`);
  await Promise.all([
    same(`asks for ${way}`, "sslmode=require", { user: "old" }),
    same(`asks for ${way}`, `sslmode=verify-full&sslrootcert=${at("ca.crt")}`, { user: "old" }),
    same(`asks for ${way}, the wrong one`, "sslmode=require", { user: "old", secret: "wrong" }),
    same(`asks for ${way}, but encryption was only a wish`, "", { user: "old" }),
  ]);
}
await serve("right", "hostssl all all all scram-sha-256 clientcert=verify-ca");
await same("wants a certificate from us", "sslmode=require");
await same("wants a certificate from us, and finds it", "sslmode=require", { home: personal });
await serve("right", "hostssl all all all trust");
await same("doesn't want a password", "sslmode=require");

for (const version of ["1.2", "1.1"]) {
  await serve("right", undefined, `ssl_min_protocol_version = 'TLSv${version}'\nssl_max_protocol_version = 'TLSv${version}'`);
  await Promise.all(["", "sslmode=require"].map((s) => same(`only TLS ${version}`, s)));
}
// Without OpenSSL: here the loader finds a file that isn't a library.
{
  await serve("right");
  mkdirSync(at("empty"));
  writeFileSync(at("empty/libssl.so.3"), "");
  const env = { LD_LIBRARY_PATH: at("empty") };
  const [wish, must] = await Promise.all(["", "sslmode=require"].map((s) => attempt("direct", s, { env })));
  say(wish!.ssl === "false" && !must!.connects && must!.said.includes("libssl3"), `without OpenSSL: ${outcome(wish!)}, and with sslmode=require ${outcome(must!)} (${must!.said})`);
  await wish!.stop();
}
}

// ---------- Everything else that says where to and as whom ----------

if (part("more")) {
  await serve("right");
  const to = (hosts: string, settings = "", who = `postgres:${password}`) => ({ address: `postgres://${who}@${hosts}/postgres?application_name=NAME${settings && `&${settings}`}` });
  const HERE = `127.0.0.1:${FIRST}`;
  const file = (name: string, text: string | Buffer, mode = 0o600) => (writeFileSync(at(name), text, { mode }), chmodSync(at(name), mode), at(name));

  // Several servers.
  await $`docker exec -u postgres ${NAME} sh -c ${`pg_basebackup -h /var/run/postgresql -D /tmp/standby -R -X stream && pg_ctl -D /tmp/standby -o "-p 5433 -c max_connections=300" -w -l /tmp/standby.log start`}`.quiet();
  follows = true;
  /** One that says that it's starting, one that says nothing, and one that hangs up. */
  const odd = { starting: FIRST + 5, silent: FIRST + 6, short: FIRST + 7 };
  for (const [kind, port] of Object.entries(odd)) createServer((c) => {
    c.on("error", () => {});
    if (kind === "short") return void c.destroy();
    if (kind === "starting") c.on("data", (b: Buffer) => void (b.length === 8 ? c.write("N") : c.end("E\0\0\0\x22SFATAL\0C57P03\0Mnot yet, wait\0\0")));
  }).listen(port, "127.0.0.1");
  const DEAD = `127.0.0.1:${FIRST + 8}`;
  const S = `127.0.0.1:${STANDBY}`;
  await Promise.all([
    same("the first isn't there", "", to(`${DEAD},${HERE}`)),
    same("the first has no address", "", to(`nowhere.invalid,${HERE}`)),
    same("the first says nothing", "", to(`127.0.0.1:${odd.silent},${HERE}`, "connect_timeout=2")),
    same("the first is starting", "", to(`127.0.0.1:${odd.starting},${HERE}`)),
    same("none is there", "", to(`${DEAD},${DEAD}`)),
    same("the first has another password", "", to(`${HERE},${HERE}`, "", "postgres:wrong")),
    same("one port for all", "", to("127.0.0.2,127.0.0.1", `port=${FIRST}`)),
    same("too many ports", "", to("127.0.0.1", "port=1,2")),
  ]);
  for (const wants of ["read-write", "primary"]) await Promise.all([S, `${S},${HERE}`, `${HERE},${S}`].map((hosts) => same("one that follows", "", to(hosts, `target_session_attrs=${wants}`))));
  {
    // libpq gives up here, though the next one is fine.
    const a = await attempt("direct", "", to(`127.0.0.1:${odd.short},${HERE}`));
    say(a.connects && a.at === "5432 postgres postgres", `the first hangs up: ${outcome(a)} ${a.at} ${a.said}`);
    await a.stop();
    const b = await attempt("direct", "", to(`${DEAD},nowhere.invalid:1`));
    say(!b.connects && b.said.includes(`port ${FIRST + 8} failed`) && b.said.includes('"nowhere.invalid", port 1 failed') && !b.said.includes(password), `it says what was wrong with each: ${b.said}`);
  }
  await psql("alter system set default_transaction_read_only = on").then(() => psql("select pg_reload_conf()"));
  await Bun.sleep(300);
  await same("one that takes no writes", "", to(HERE, "target_session_attrs=read-write"));
  await serve("right");

  // Addresses that somebody has looked up already.
  await Promise.all([
    same("hostaddr", "", to("localhost", `hostaddr=127.0.0.1&port=${FIRST}&sslmode=verify-full&sslrootcert=${at("ca.crt")}`)),
    same("hostaddr, for another host", "", to("db.example", `hostaddr=127.0.0.1&port=${FIRST}&sslmode=verify-full&sslrootcert=${at("ca.crt")}`)),
    same("hostaddr alone", "", to("", `hostaddr=127.0.0.1&port=${FIRST}&sslmode=verify-full&sslrootcert=${at("ca.crt")}`)),
    same("a name in hostaddr", "", to("localhost", `hostaddr=localhost&port=${FIRST}`)),
  ]);

  // Sockets of this machine.
  const encoded = encodeURIComponent(sockets);
  await $`docker exec ${NAME} chmod 777 /sockets/.s.PGSQL.5432`.quiet();
  for (const local of ["trust", "scram-sha-256"]) {
    await serve("right", undefined, "", local);
    await Promise.all([
      same(`a socket, ${local}`, "", to(encoded)),
      same(`a socket, ${local}`, "", { address: `postgres:///postgres?host=${encoded}&user=postgres&password=${password}&application_name=NAME` }),
      same(`a socket, ${local}, encrypted`, "", to(encoded, "sslmode=require")),
      same(`a socket, ${local}, tied`, "", to(encoded, "channel_binding=require")),
      same(`a socket, ${local}, the wrong password`, "", to(encoded, "", "postgres:wrong")),
      same(`a socket that isn't there, ${local}, then one that is`, "", to(`%2Fnowhere,${encoded}`)),
      same(`a socket on another port, ${local}`, "", to(`${encoded}:1`)),
    ]);
  }
  {
    const s = await attempt("direct", "", { ...to(encoded), env: { ONEBASE_DB_POOL: "3" } });
    const answers = await Promise.all(Array.from({ length: 200 }, (_, i) => call(s, i % 2 ? "count" : "bump", { name: "socket" })));
    say(s.connects && answers.every((a) => "value" in a), "200 calls through a socket", ...answers.filter((a) => "error" in a).slice(0, 1).map((a) => JSON.stringify(a)));
    // Something that goes over its limit is cancelled over a socket as well.
    await Promise.all([psql("begin; lock table documents in access exclusive mode; select pg_sleep(13); commit"), Bun.sleep(500).then(async () => {
      const a = await call(s, "count", { name: "waits" });
      await Bun.sleep(500);
      const left = await psql("select count(*) from pg_stat_activity where application_name ~ '^a[0-9]+$' and wait_event_type = 'Lock'");
      say("error" in a && left === "0", `a query that waits for a lock, through a socket: ${JSON.stringify(a)}, ${left} still wait`);
    })]);
    await s.stop();
  }
  await serve("right");

  // Variables. What the address says wins.
  const env = { PGHOST: "127.0.0.1", PGPORT: String(FIRST), PGUSER: "postgres", PGPASSWORD: password, PGDATABASE: "postgres" };
  const bareUrl = { address: "postgres://?application_name=NAME" };
  await Promise.all([
    same("everything from variables", "", { ...bareUrl, env }),
    same("PGSSLMODE", "", { ...bareUrl, env: { ...env, PGSSLMODE: "verify-full" } }),
    same("PGSSLMODE and PGSSLROOTCERT", "", { ...bareUrl, env: { ...env, PGSSLMODE: "verify-full", PGSSLROOTCERT: at("ca.crt") } }),
    same("PGSSLMODE, but the address says otherwise", "sslmode=disable", { env: { PGSSLMODE: "verify-full" } }),
    same("PGPASSWORD, but the address says otherwise", "", { secret: "wrong", env: { PGPASSWORD: password } }),
    same("PGCHANNELBINDING", "sslmode=disable", { env: { PGCHANNELBINDING: "require" } }),
    same("PGDATABASE, one that isn't there", "", { ...bareUrl, env: { ...env, PGDATABASE: "nothing" } }),
    same("PGTARGETSESSIONATTRS", "", { ...to(`${S},${HERE}`), env: { PGTARGETSESSIONATTRS: "primary" } }),
    same("PGOPTIONS that the server doesn't take", "", { env: { PGOPTIONS: "-c nonsense=1" } }),
    same("a mode that doesn't exist", "", { env: { PGSSLMODE: "always" } }),
  ]);

  // The password file.
  const kept = file("pass", `127.0.0.1:${FIRST}:other:*:wrong\n127.0.0.1:*:postgres:postgres:${password}\n`);
  const own = at("with-pass");
  mkdirSync(own);
  file("with-pass/.pgpass", `# a note\n*:*:*:postgres:${password}\n`);
  const none = to(HERE, "", "postgres");
  await Promise.all([
    same("no password", "", none),
    same("~/.pgpass", "", { ...none, home: own }),
    same("~/.pgpass, but the address has one", "", { ...to(HERE, "", "postgres:wrong"), home: own }),
    same("PGPASSFILE", "", { ...none, env: { PGPASSFILE: kept } }),
    same("passfile", "", to(HERE, `passfile=${kept}`, "postgres")),
    same("a password file that others can read", "", to(HERE, `passfile=${file("open", `*:*:*:*:${password}\n`, 0o644)}`, "postgres")),
    same("a password file for others", "", to(HERE, `passfile=${file("others", `*:*:*:somebody:${password}\n`)}`, "postgres")),
    same("a password file for one of two", "", to(`${DEAD},${HERE}`, `passfile=${kept}`, "postgres")),
  ]);

  // Certificates of one's own.
  await $`openssl pkey -in ${at("client.key")} -outform DER -out ${at("client.der")}`.quiet();
  await $`openssl pkey -in ${at("client.key")} -aes256 -passout pass:open -out ${at("locked.key")}`.quiet();
  for (const name of ["client.key", "client.der", "locked.key", "right.key"]) chmodSync(at(name), 0o600);
  file("open.key", readFileSync(at("client.key")), 0o644);
  const cert = (key: string, more = "", crt = "client.crt") => `sslmode=require&sslcert=${at(crt)}&sslkey=${at(key)}${more}`;
  for (const [rule, name] of [["scram-sha-256 clientcert=verify-ca", "wants a certificate too"], ["cert", "wants only a certificate"], ["scram-sha-256", "wants none"]] as const) {
    await serve("right", `hostssl all all all ${rule}`);
    await Promise.all([
      same(`${name}: the right one`, cert("client.key")),
      same(`${name}: a key in DER`, cert("client.der")),
      same(`${name}: a key others can read`, cert("open.key")),
      same(`${name}: a key that isn't there`, cert("nothing")),
      same(`${name}: somebody else's key`, cert("right.key")),
      same(`${name}: a locked key`, cert("locked.key", "&sslpassword=open")),
      same(`${name}: a locked key, the wrong password`, cert("locked.key", "&sslpassword=shut")),
      same(`${name}: a certificate that isn't there`, cert("client.key", "", "nothing")),
      same(`${name}: one from somebody the server doesn't know`, cert("not-ours.key", "", "not-ours.crt")),
      same(`${name}: a key others can read, but encryption is only a wish`, cert("open.key").replace("require", "prefer")),
      same(`${name}: from ~/.postgresql`, "sslmode=require", { home: personal }),
      same(`${name}: none`, "sslmode=require"),
    ]);
  }

  // Certificates that no longer count.
  const list = async (name: string, revoke: boolean) => {
    const own = at("ca-right");
    writeFileSync(join(own, "number"), "01\n");
    const about = ["-config", join(own, "ca"), "-cert", at("ca.crt"), "-keyfile", at("ca.key")];
    if (revoke) await $`openssl ca ${about} -revoke ${at("right.crt")}`.quiet();
    await $`openssl ca ${about} -gencrl -crldays 30 -out ${at(name)}`.quiet();
  };
  await list("clean.crl", false);
  await list("revoked.crl", true);
  const hash = (await $`openssl crl -in ${at("revoked.crl")} -hash -noout`.quiet()).stdout.toString().trim();
  mkdirSync(at("lists"));
  file(`lists/${hash}.r0`, readFileSync(at("revoked.crl")));
  const wary = at("wary");
  mkdirSync(join(wary, ".postgresql"), { recursive: true });
  file("wary/.postgresql/root.crl", readFileSync(at("revoked.crl")));
  await serve("right");
  for (const mode of ["require", "verify-full", "prefer"]) {
    const trust = `sslmode=${mode}&sslrootcert=${at("ca.crt")}`;
    await Promise.all([
      same("a list without it", `${trust}&sslcrl=${at("clean.crl")}`), same("a list with it", `${trust}&sslcrl=${at("revoked.crl")}`), same("a folder of lists", `${trust}&sslcrldir=${at("lists")}`),
      same("~/.postgresql/root.crl", trust, { home: wary }), same("PGSSLCRL", trust, { env: { PGSSLCRL: at("revoked.crl") } }),
    ]);
  }
  {
    // libpq connects as if nobody had asked for the list.
    const a = await attempt("direct", `sslmode=verify-full&sslrootcert=${at("ca.crt")}&sslcrl=${at("nothing")}`);
    say(!a.connects && a.said.includes("the list of revoked certificates"), `a list that isn't there: ${outcome(a)} ${a.said}`);
  }

  // Versions.
  for (const version of ["1.2", "1.3"]) {
    await serve("right", undefined, `ssl_min_protocol_version = 'TLSv${version}'\nssl_max_protocol_version = 'TLSv${version}'`);
    await Promise.all(["ssl_min_protocol_version=TLSv1.3", "ssl_max_protocol_version=TLSv1.2", "ssl_min_protocol_version=TLSv1.3&ssl_max_protocol_version=TLSv1.2"].map((s) => same(`only TLS ${version}`, `sslmode=require&${s}`)));
  }
  await serve("right");

  // Passwords that have to be normalized first, or can't be.
  const odds = ["p\u00e4ssw\u00f6rd", "e\u0301", "\u2168", "a\u00adb\u00e9", "a\u00a0b", "\u06271", "1\u0627", "\u0627a\u0628", "\u0627b\u0627", "\u00e9\u0007", "\ud83e\ude78", "\u200b", "\u00ad", "\u0221", "\ufb01\u1e9b\u0323", "\ufe13\u00e9", "\ufcf4", "p'\\ %&?#/\u00e9"];
  await psql(odds.map((p, i) => `create user odd${i} superuser password E'${p.replace(/['\\]/g, "\\$&")}'`).join("; "));
  await Promise.all(odds.map((p, i) => same(`the password ${JSON.stringify(p)}`, "", { ...to(HERE, "", `odd${i}:${encodeURIComponent(p)}`) })));
  await Promise.all([["\u00e9", 1], ["IX", 2], ["ab\u00e9", 3], ["a b", 4]].map(([p, i]) => same(`the password ${JSON.stringify(p)} for the one that's the same`, "", { ...to(HERE, "", `odd${i}:${encodeURIComponent(p as string)}`) })));
  {
    const refused = await attempt("direct", "require_auth=none");
    const known = await attempt("direct", "", { env: { PGREQUIREAUTH: "none" } });
    say(!refused.connects && refused.said.includes("require_auth") && !known.connects && known.said.includes("PGREQUIREAUTH") && !refused.said.includes(password), `what it doesn't know: ${refused.said} ${known.said}`);
  }
}

// ---------- The password tied to the certificate ----------

const TRUSTED = `sslmode=verify-full&sslrootcert=${at("ca.crt")}`;
const BINDINGS = ["", "&channel_binding=disable", "&channel_binding=prefer", "&channel_binding=require"];
if (part("binding")) {
  // What's hashed is the server's certificate, with the hash that its signature uses. These sign themselves.
  const kinds: Record<string, string[]> = {
    "rsa-sha256": ["-newkey", "rsa:2048", "-sha256"],
    "rsa-sha384": ["-newkey", "rsa:2048", "-sha384"],
    "rsa-sha512": ["-newkey", "rsa:2048", "-sha512"],
    "rsa-sha1": ["-newkey", "rsa:2048", "-sha1"],
    "rsa-pss": ["-newkey", "rsa:2048", "-sha384", "-sigopt", "rsa_padding_mode:pss"],
    "ecdsa-sha256": ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-sha256"],
    "ecdsa-sha384": ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-384", "-sha384"],
    ed25519: ["-newkey", "ed25519"],
  };
  for (const [name, how] of Object.entries(kinds)) {
    await $`openssl req -x509 ${how} -nodes -days 2 -subj /CN=localhost -keyout ${at(`${name}.key`)} -out ${at(`${name}.crt`)}`.quiet();
    for (const end of ["key", "crt"]) await inside(`umask 077; cat > ${DATA}/${name}.${end}`, readFileSync(at(`${name}.${end}`), "utf8"));
    await serve(name);
    const results = await Promise.all(["&channel_binding=require", "", "&channel_binding=disable"].map((b) => same(`signed with ${name}`, `sslmode=require${b}`)));
    const want = name === "ed25519" ? ["refuses", "refuses", "connects, encrypted"] : Array(3).fill("connects, encrypted");
    say(Bun.deepEquals(results, want), `a certificate signed with ${name}: ${results.join(" / ")}`);
  }

  // Somebody in the middle: shows a certificate of their own, connects to the real server, and passes along what both say.
  // "strips": without the offer to tie the password to the certificate. "ends": the same, but not encrypted on the way to the
  // server, as with some proxies; then that has nothing to offer. "asks": connects to nobody, and just asks for the password.
  let middle: "passes" | "strips" | "ends" | "asks" = "passes";
  const told: string[] = [];
  const pipe = (from: Socket, to: Socket, change = (b: Buffer) => b) => {
    from.on("data", (b: Buffer) => void to.write(change(b)));
    from.on("close", () => to.destroy());
    from.on("error", () => to.destroy());
    to.on("error", () => from.destroy());
  };
  const PLUS = "SCRAM-SHA-256-PLUS\0";
  const hear = (b: Buffer) => {
    const first = /SCRAM-SHA-256(?:-PLUS)?\0[^]{4}([^,]*),/.exec(b.toString("latin1"));
    if (b[0] === 0x70 && first) told.push(first[1]!);
    return b;
  };
  const strip = (b: Buffer) => {
    if (middle !== "strips" || b[0] !== 0x52 || !b.includes(PLUS)) return b;
    const rest = Buffer.from(b.toString("latin1").replace(PLUS, ""), "latin1");
    rest.writeUInt32BE(b.readUInt32BE(1) - PLUS.length, 1);
    return rest;
  };
  const MIDDLE = FIRST + 2;
  const inTheMiddle = createTlsServer({ key: readFileSync(at("not-ours.key")), cert: readFileSync(at("not-ours.crt")) }, (client) => {
    if (middle === "asks") {
      client.on("error", () => {});
      client.once("data", () => {
        client.write(Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 3]));
        client.once("data", (b: Buffer) => (told.push(b.includes(password) ? "the password" : "something else"), client.destroy()));
      });
      return;
    }
    const plain = connectPlain(FIRST, "127.0.0.1");
    plain.on("error", () => client.destroy());
    if (middle === "ends") return pipe(client, plain, hear), pipe(plain, client);
    client.pause();
    plain.write(Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]));
    plain.once("data", () => {
      const up = connectTls({ socket: plain, rejectUnauthorized: false }, () => {
        pipe(client, up, hear);
        pipe(up, client, strip);
        client.resume();
      });
      up.on("error", () => client.destroy());
    });
    client.on("error", () => plain.destroy());
  });
  // It agrees to encrypt by itself, so that the rest can be left to a server that always does.
  const front = createServer((client) => {
    client.on("error", () => {});
    client.once("data", (b: Buffer) => {
      const asks = b.length === 8 && b.readUInt32BE(4) === 80877103;
      const next = connectPlain(asks ? MIDDLE + 1 : FIRST, "127.0.0.1");
      if (asks) client.write("S");
      else next.write(b);
      pipe(client, next);
      pipe(next, client);
    });
  });
  await new Promise<void>((resolve) => void inTheMiddle.listen(MIDDLE + 1, "127.0.0.1", resolve));
  await new Promise<void>((resolve) => void front.listen(MIDDLE, "127.0.0.1", resolve));
  await serve("right");
  const CONNECTS = "connects, encrypted";
  const CLEAR = "connects, in the clear"; // says the server, who only sees the second half of the way
  const P = "p=tls-server-end-point";
  // What the server hears about encryption, and what comes of it, in the order of BINDINGS.
  for (const [how, flags, wants] of [
    ["passes", [P, "n", P, P], ["refuses", CONNECTS, "refuses", "refuses"]],
    ["strips", ["y", "n", "y", ""], ["refuses", CONNECTS, "refuses", "refuses"]],
    ["ends", ["y", "n", "y", ""], [CLEAR, CLEAR, CLEAR, "refuses"]],
    ["asks", ["the password", "the password", "the password", ""], ["refuses", "refuses", "refuses", "refuses"]],
  ] as const) {
    middle = how;
    for (const [i, b] of BINDINGS.entries()) {
      told.length = 0;
      const result = await same(`somebody in the middle who ${how}`, `sslmode=require${b}`, { port: MIDDLE });
      const heard = [...new Set(told)].join(" ");
      say(result === wants[i] && heard === flags[i], `somebody in the middle who ${how}${b}: ${result}, and the server heard "${heard}"`);
    }
  }
  for (const how of ["passes", "strips"] as const) {
    middle = how;
    await Promise.all(["", "channel_binding=require", TRUSTED, `sslmode=verify-ca&sslrootcert=${at("ca.crt")}`].map((s) => same(`somebody in the middle who ${how}`, s, { port: MIDDLE })));
  }

  // Every setting with every way to sign in.
  await Promise.all(["sslmode=disable&channel_binding=require", "sslmode=disable&channel_binding=prefer", "channel_binding=require", "sslmode=allow&channel_binding=require", "sslmode=require&channel_binding=always", "sslmode=require&channel_binding="].map((s) => same("tied or not", s)));
  await same("the wrong password", "sslmode=require&channel_binding=require", { secret: "wrong" });
  for (const [way, user] of [["md5", "old"], ["password", "old"], ["password", "postgres"], ["trust", "postgres"], ["reject", "postgres"]] as const) {
    await serve("right", `host all all all ${way}`);
    const results = await Promise.all(BINDINGS.map((b) => same(`asks for ${way}, as ${user}`, `sslmode=require${b}`, { user })));
    say(results[3] === "refuses" && results.slice(0, 3).every((x) => x === (way === "reject" ? "refuses" : CONNECTS)), `asks for ${way}, as ${user}: ${results.join(" / ")}`);
  }
  await serve("off");
  await Promise.all(BINDINGS.map((b) => same("a server that doesn't encrypt", b.slice(1))));
}

// ---------- What can happen on the way ----------

await serve("right");
/** "inject": a message in the clear right behind the word that the server encrypts. "break": it ends in the handshake.
    "silent": nothing comes after that word. "deaf": nothing comes at all. */
let wire: "fine" | "inject" | "break" | "silent" | "deaf" = "fine";
const WIRE = FIRST + 1;
let clearCancel = 0;
let questions = 0;
/** What the first encrypted message says in the clear about where it goes. */
const hellos: string[] = [];
type Way = { up?: Bun.Socket<any>; left: Buffer[]; waiting: Buffer[]; first: boolean; asked: boolean; stuck: boolean };
const wires = new Set<Bun.Socket<Way>>();
function send(to: Bun.Socket<any>, queue: Buffer[], bytes?: Uint8Array) {
  if (bytes) queue.push(Buffer.from(bytes));
  while (queue.length) {
    const n = Math.max(0, to.write(queue[0]!));
    if (n < queue[0]!.length) return void (queue[0] = queue[0]!.subarray(n));
    queue.shift();
  }
}
for (const hostname of ["127.0.0.1", "::1"]) Bun.listen<Way>({
  hostname,
  port: WIRE,
  socket: {
    async open(s) {
      wires.add(s);
      const d: Way = (s.data = { left: [], waiting: [], first: true, asked: false, stuck: false });
      const up = await Bun.connect<any>({ hostname: "127.0.0.1", port: FIRST, socket: {
        data(_u, bytes) {
          if (d.stuck) return;
          if (d.first && d.asked && bytes[0] === 0x53) {
            d.first = false;
            if (wire === "inject") bytes = Buffer.concat([bytes, Buffer.from("E\0\0\0\x1aSFATAL\0C28000\0Mfooled\0\0")]);
            if (wire === "silent") d.stuck = true;
          }
          send(s, d.left, bytes);
        },
        drain: (u) => send(u, d.waiting),
        close: () => void s.end(),
      } }).catch(() => null);
      if (!up) return void s.terminate();
      d.up = up;
      send(up, d.waiting);
    },
    data(s, bytes) {
      const d = s.data;
      if (bytes.length === 8 && Buffer.from(bytes).readUInt32BE(4) === 80877103) (d.asked = true), questions++;
      else if (bytes.length >= 8 && Buffer.from(bytes).readUInt32BE(4) === 80877102) clearCancel++;
      else if (bytes[0] === 0x16 && bytes[5] === 1) hellos.push(Buffer.from(bytes).toString("latin1"));
      if (d.asked && wire === "break" && bytes[0] === 0x16) return void s.terminate();
      if (wire === "deaf") return;
      if (d.up) send(d.up, d.waiting, bytes);
      else d.waiting.push(Buffer.from(bytes));
    },
    drain: (s) => send(s, s.data.left),
    close(s) { wires.delete(s); s.data?.up?.end(); },
  },
});
if (part("way")) {
for (const host of ["127.0.0.1", "[::1]", "localhost"]) {
  hellos.length = 0;
  await same(`on the way to ${host}`, TRUSTED, { port: WIRE, host });
  const named = hellos.filter((h) => h.includes(host.replace(/[[\]]/g, ""))).length;
  say(hellos.length > 0 && named === (host === "localhost" ? hellos.length : 0), `${named} of ${hellos.length} connections to ${host} said so in the clear`);
}
for (const now of ["fine", "inject", "break"] as const) {
  wire = now;
  await Promise.all(["", "sslmode=allow", "sslmode=require", TRUSTED].map((s) => same(`on the way: ${now}`, s, { port: WIRE })));
}
for (const now of ["silent", "deaf"] as const) {
  wire = now;
  // Starting takes two connections, one after the other.
  const tries = await Promise.all(["", "sslmode=require", TRUSTED].map((s) => attempt("direct", s, { port: WIRE })));
  for (const t of tries) say(!t.connects && t.ms > 18_000 && t.ms < 25_000, `on the way: ${now}: ${outcome(t)} after ${(t.ms / 1000).toFixed(1)} s (${t.said.split("\n").at(-1)})`);
}
wire = "fine";
}

// ---------- At work ----------

if (part("work")) {
const sql = new SQL(`postgres://postgres:${password}@127.0.0.1:${FIRST}/postgres`, { max: 2, tls: false });
const s = await attempt("direct", TRUSTED, { port: WIRE, env: { ONEBASE_MAX_DOCUMENT_MB: "20", ONEBASE_MAX_WRITE_MB: "50" } });
say(s.connects && s.ssl === "true", "a server at work", outcome(s), s.said);

// Large values: as a parameter on the way there, as a row on the way back, and many rows at once.
for (const size of [1, 16_383, 16_384, 16_385, 65_535, 65_536, 65_537, 900_000]) {
  const x = Array.from({ length: Math.ceil(size / 36) }, () => crypto.randomUUID()).join("").slice(0, size);
  const a = await call(s, "put", { x });
  say("value" in a && a.value === x, `a document of ${size} bytes there and back`, "error" in a ? a.error : "");
}
for (const bytes of [3_000_000, 12_000_000]) {
  const a = await call(s, "large", { bytes });
  say("value" in a && Bun.deepEquals(a.value, [bytes, true]), `a document of ${bytes} bytes, more than sockets hold:`, JSON.stringify(a));
}
{
  const x = crypto.randomUUID().repeat(10_000);
  const kept = await Promise.all(Array.from({ length: 12 }, (_, i) => call(s, "keep", { docs: [{ group: "large", x: `${i}${x}` }] })));
  const answers = await Promise.all(Array.from({ length: 6 }, () => call(s, "kept", { group: "large", how: "as they are" })));
  say(kept.every((a) => "value" in a) && answers.every((a) => "value" in a && a.value.length === 12 && a.value.every((d: any) => d.x.endsWith(x))), "answers of 4 MB, six at once", ...answers.flatMap((a) => ("error" in a ? [a.error] : [])).slice(0, 1));
}
// Many small ones at once.
{
  const answers = await Promise.all(Array.from({ length: 3000 }, (_, i) => call(s, i % 3 ? "count" : "bump", { name: `n${i % 100}` })));
  const counts = await Promise.all(Array.from({ length: 100 }, (_, i) => call(s, "count", { name: `n${i}` })));
  const total = counts.reduce((n, a) => n + ("value" in a ? a.value : 0), 0);
  say(answers.every((a) => "value" in a) && total === 1000, `3,000 calls at once, ${answers.filter((a) => "error" in a).length} failed, ${total} of 1000 writes there`);
}
// Something the database has to wait for goes over its limit: it's told to stop, and that isn't said in the clear.
{
  const waiting = async () => Number((await sql`select count(*) as n from pg_stat_activity where application_name ~ '^a[0-9]+$' and wait_event_type = 'Lock'`)[0].n);
  let release!: () => void;
  const locked = Promise.withResolvers<void>();
  const holding = sql.begin(async (tx) => {
    await tx`lock table documents in access exclusive mode`;
    locked.resolve();
    await new Promise<void>((resolve) => (release = resolve));
  });
  await locked.promise;
  const before = questions;
  const slow = call(s, "count", { name: "slow" });
  await Bun.sleep(500);
  const during = await waiting();
  const a = await slow;
  await Bun.sleep(500);
  const after = await waiting();
  const said = (await $`docker logs ${NAME}`.quiet()).stderr.toString();
  say("error" in a && during > 0 && after === 0 && said.includes("canceling statement due to user request") && questions > before && !clearCancel, `a query that waits for a lock: ${JSON.stringify(a)}; ${during} waited, ${after} once it was cancelled; ${clearCancel} cancelled in the clear`);
  release();
  await holding;
  say("value" in (await call(s, "count", { name: "slow" })), "it goes on after that");
}
// The way there goes silent: new connections give up after 10 seconds, and what needs none goes on.
{
  wire = "silent";
  for (const w of [...wires]) w.terminate();
  const from = performance.now();
  const calls = Array.from({ length: 10 }, (_, i) => call(s, "count", { name: `silent ${i}` }));
  let slowest = 0;
  let healthy = true;
  while (performance.now() - from < 3000) {
    const at = performance.now();
    healthy &&= await fetch(`${s.url}/api/health`).then((r) => r.ok, () => false);
    slowest = Math.max(slowest, performance.now() - at);
    await Bun.sleep(20);
  }
  const answers = await Promise.all(calls);
  const took = performance.now() - from;
  say(healthy && slowest < 200 && answers.every((a) => "error" in a) && took < 35_000, `silent in the handshake: ${JSON.stringify([...new Set(answers.map((a) => JSON.stringify(a)))])} after ${(took / 1000).toFixed(1)} s; /api/health took ${slowest.toFixed(0)} ms at most`);
  wire = "fine";
  for (const w of [...wires]) w.terminate();
  const back = performance.now();
  while ("error" in (await call(s, "count", { name: "a" })) && performance.now() - back < 15_000) await Bun.sleep(20);
  say(performance.now() - back < 12_000, `it works again after ${(performance.now() - back).toFixed(0)} ms`);
}
// The database restarts while 20 clients write.
{
  let on = true;
  let confirmed = 0;
  const told = new Set<string>();
  const writers = Array.from({ length: 20 }, async () => {
    while (on) {
      const a = await call(s, "bump", { name: "restart" });
      if ("value" in a) confirmed++;
      else told.add(a.error), await Bun.sleep(20);
    }
  });
  await Bun.sleep(500);
  await $`docker restart -t 2 ${NAME}`.quiet();
  await up();
  const from = performance.now();
  while ("error" in (await call(s, "bump", { name: "after" })) && performance.now() - from < 15_000) await Bun.sleep(20);
  const back = performance.now() - from;
  await Bun.sleep(500);
  on = false;
  await Promise.all(writers);
  const saved = ((await call(s, "count", { name: "restart" })) as any).value;
  const unsure = [...told].filter((e) => e.includes("may still have been saved")).length;
  say(back < 10_000 && confirmed > 0 && saved >= confirmed && (unsure > 0 || saved === confirmed), `a restart under 20 writers: it writes again after ${back.toFixed(0)} ms, ${confirmed} confirmed, ${saved} saved`, ...told);
}
// Connections that come and go leave nothing behind.
{
  const files = () => readdirSync(`/proc/${s.pid}/fd`).length;
  const memory = () => Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${s.pid}/status`, "utf8"))![1]);
  const churn = async (rounds: number) => {
    for (let i = 0; i < rounds; i++) {
      await sql`select pg_terminate_backend(pid) from pg_stat_activity where application_name ~ '^a[0-9]+$'`.catch(() => {});
      await Promise.all(Array.from({ length: 10 }, (_, k) => call(s, "count", { name: `churn ${i} ${k}` })));
    }
  };
  await churn(40);
  const [mb, open] = [memory(), files()];
  await churn(150);
  say(memory() - mb < 8000 && files() - open < 10, `150 times all connections were ended: ${memory() - mb} KB and ${files() - open} open files more`);
}
await s.stop();
await sql.close({ timeout: 1 }).catch(() => {});
}
console.log(`${good} situations right, ${bad} not.${part("certificates") ? ` Modes and certificates: ${Object.entries(seen).map(([k, n]) => `${n} ${k}`).join("; ")}` : ""}`);
await done(bad ? 1 : 0);
