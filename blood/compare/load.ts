// One load process: keeps `connections` requests in flight over raw sockets and counts the answers.
// bun load.ts <port> <connections> <seconds> <endpoint> <json body>...     TOKEN: who is calling
// With /api/sync as the endpoint, the calls go over one socket for each connection. Their bodies need a `kind` there.
import { connect } from "node:net";

const [port, connections, seconds, endpoint, ...bodies] = process.argv.slice(2);
const { TOKEN } = process.env;
const requests = bodies.map((b) => Buffer.from(`POST ${endpoint} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n${TOKEN ? `Authorization: Bearer ${TOKEN}\r\n` : ""}Content-Length: ${Buffer.byteLength(b)}\r\n\r\n${b}`));
const latencies: number[] = [];
let failed = 0;
let next = 0;
const warm = performance.now() + 500;
const end = warm + Number(seconds) * 1000;

const overSocket = (done: () => void) => {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/sync`);
  let sentAt = 0;
  const send = () => {
    sentAt = performance.now();
    if (sentAt >= end) return void (socket.close(), done());
    const at = next++;
    socket.send(`{"type":"call","requestId":${at},${bodies[at % bodies.length]!.slice(1)}`);
  };
  socket.onopen = () => (TOKEN ? socket.send(JSON.stringify({ type: "auth", token: TOKEN })) : send());
  socket.onerror = () => (failed++, done());
  socket.onmessage = ({ data }) => {
    if (data.startsWith('{"type":"result"') || data.startsWith('{"type":"transition"')) {
      if (!data.includes('"ok":true')) failed++;
      const now = performance.now();
      if (now >= warm && now < end) latencies.push(now - sentAt);
    } else if (!data.startsWith('{"type":"auth","ok":true')) return;
    send();
  };
};
const overHttp = (done: () => void) => {
  const socket = connect(Number(port), "127.0.0.1");
  socket.setNoDelay(true);
  let sentAt = 0;
  let left = -1; // bytes of the answer still to come, or -1 before its head
  let head = "";
  const send = () => {
    sentAt = performance.now();
    if (sentAt >= end) return void (socket.destroy(), done());
    socket.write(requests[next++ % requests.length]!);
  };
  socket.on("connect", send);
  socket.on("error", () => (failed++, done()));
  socket.on("data", (chunk) => {
    if (left < 0) {
      head += chunk.toString("latin1");
      const at = head.indexOf("\r\n\r\n");
      if (at < 0) return;
      if (!head.startsWith("HTTP/1.1 200")) failed++;
      left = Number(/content-length: (\d+)/i.exec(head)![1]) - (head.length - at - 4);
      head = "";
    } else left -= chunk.length;
    if (left > 0) return;
    left = -1;
    const now = performance.now();
    if (now >= warm && now < end) latencies.push(now - sentAt);
    send();
  });
};
await Promise.all(Array.from({ length: Number(connections) }, () => new Promise<void>(endpoint === "/api/sync" ? overSocket : overHttp)));
latencies.sort((a, b) => a - b);
console.log(JSON.stringify({ n: latencies.length, failed, p50: latencies[latencies.length >> 1], p99: latencies[Math.floor(latencies.length * 0.99)] }));
