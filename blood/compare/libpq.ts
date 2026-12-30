// What the system's libpq does with an address, for tls.ts: connects, or says why not. With OpenSSL's and libpq's own files and variables.
//   bun compare/libpq.ts <address>
import { CString, dlopen, ptr } from "bun:ffi";

const { symbols: pq } = dlopen("libpq.so.5", {
  PQconnectdbParams: { args: ["ptr", "ptr", "int"], returns: "ptr" },
  PQstatus: { args: ["ptr"], returns: "int" },
  PQerrorMessage: { args: ["ptr"], returns: "ptr" },
  PQexec: { args: ["ptr", "ptr"], returns: "ptr" },
  PQgetvalue: { args: ["ptr", "int", "int"], returns: "ptr" },
  PQfinish: { args: ["ptr"], returns: "void" },
});
const kept: Uint8Array[] = [];
const text = (s: string) => (kept.push(Buffer.from(`${s}\0`)), ptr(kept.at(-1)!));
const list = (all: string[]) => (kept.push(new Uint8Array(new BigUint64Array([...all.map((s) => BigInt(text(s))), 0n]).buffer)), ptr(kept.at(-1)!));
// The address comes last, so it wins.
const c = pq.PQconnectdbParams(list(["connect_timeout", "dbname"]), list(["10", process.argv[2]!]), 1);
const fine = pq.PQstatus(c) === 0;
const first = (sql: string) => new CString(pq.PQgetvalue(pq.PQexec(c, text(sql)), 0, 0)!).toString();
console.log(JSON.stringify(fine
  ? { connects: true, ssl: first("select ssl::text from pg_stat_ssl where pid = pg_backend_pid()"), at: first("select current_setting('port') || ' ' || current_user || ' ' || current_database()") }
  : { connects: false, said: new CString(pq.PQerrorMessage(c)!).toString().trim() }));
pq.PQfinish(c);
