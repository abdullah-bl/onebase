//! One thread, one event loop. Each round reads every ready socket, runs the mutations that arrived
//! in one transaction (a savepoint each), then what they changed and the reads, then sends.

use crate::functions::{is_mutation, run_mutation};
use crate::live::{Hub, answer, failure};
use crate::store::{Ctx, Store};
use crate::ws;
use mio::net::{TcpListener, TcpStream};
use mio::{Events, Interest, Poll, Token};
use serde::Deserialize;
use serde_json::value::RawValue;
use std::borrow::Cow;
use std::io::{ErrorKind, Read, Write};
use std::net::SocketAddr;
use std::rc::Rc;
use std::time::{Duration, Instant};

const LISTENER: Token = Token(usize::MAX);
const MAX_HEAD: usize = 16 << 10;
const MAX_BODY: usize = 1 << 20;
/// A client this far behind is disconnected.
const MAX_UNSENT: usize = 16 << 20;
/// Past this, a client gets only the newest result of each query, once it has caught up.
const BEHIND: usize = 256 << 10;
const IDLE: Duration = Duration::from_secs(120);
const SWEEP: Duration = Duration::from_secs(5);
const READ: usize = 64 << 10;

struct Sub {
    id: Rc<str>,
    query: usize,
    /// The client hasn't been sent the newest result yet. If it's behind, that waits until it has
    /// caught up, and it gets only the newest one then.
    changed: bool,
}

struct Conn {
    stream: TcpStream,
    rx: Vec<u8>,
    tx: Vec<u8>,
    sent: usize,
    websocket: bool,
    /// Close once everything is sent.
    closing: bool,
    /// Close at the end of this round.
    dead: bool,
    seen: Instant,
    subs: Vec<Sub>,
    /// A message still arriving in parts.
    partial: Vec<u8>,
    /// This round's answers.
    results: Vec<String>,
}

#[derive(Clone, Copy, PartialEq)]
enum What {
    /// `/api/query`, whose answers are cached.
    HttpCached,
    Http,
    Call,
    Sub,
    Unsub,
}

/// Something a client asked for.
struct Job {
    slot: usize,
    what: What,
    mutation: bool,
    /// The client's number for it, as JSON.
    id: Rc<str>,
    path: String,
    args: String,
}

#[derive(Deserialize)]
struct HttpCall<'a> {
    #[serde(borrow)]
    path: Cow<'a, str>,
    #[serde(borrow)]
    args: Option<&'a RawValue>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Message<'a> {
    #[serde(borrow)]
    r#type: Cow<'a, str>,
    #[serde(borrow)]
    kind: Option<Cow<'a, str>>,
    #[serde(borrow)]
    path: Option<Cow<'a, str>>,
    #[serde(borrow)]
    args: Option<&'a RawValue>,
    #[serde(borrow)]
    id: Option<&'a RawValue>,
    #[serde(borrow)]
    request_id: Option<&'a RawValue>,
}

fn raw(json: Option<&RawValue>, fallback: &str) -> String {
    json.map_or(fallback, |j| j.get()).to_string()
}

struct Server {
    store: Store,
    hub: Hub,
    conns: Vec<Option<Conn>>,
    free: Vec<usize>,
    jobs: Vec<Job>,
    /// Connections with something to send or to close this round.
    active: Vec<usize>,
    /// Connections with more to read than one round allows.
    unread: Vec<usize>,
    buffer: Box<[u8]>,
}

pub fn serve(address: SocketAddr, store: Store) -> std::io::Result<()> {
    let mut poll = Poll::new()?;
    let mut listener = TcpListener::bind(address)?;
    poll.registry().register(&mut listener, LISTENER, Interest::READABLE)?;
    println!("Listening on http://{address}");
    let mut events = Events::with_capacity(1024);
    let mut s = Server {
        store,
        hub: Hub::default(),
        conns: Vec::new(),
        free: Vec::new(),
        jobs: Vec::new(),
        active: Vec::new(),
        unread: Vec::new(),
        buffer: vec![0; READ].into(),
    };
    let mut swept = Instant::now();
    loop {
        let wait = if s.unread.is_empty() { Duration::from_secs(1) } else { Duration::ZERO };
        match poll.poll(&mut events, Some(wait)) {
            Err(e) if e.kind() != ErrorKind::Interrupted => return Err(e),
            _ => {}
        }
        let now = Instant::now();
        for slot in std::mem::take(&mut s.unread) {
            s.receive(slot, now);
        }
        for event in events.iter() {
            if event.token() == LISTENER {
                continue;
            }
            let slot = event.token().0;
            if event.is_writable() {
                s.active.push(slot);
            }
            if event.is_readable() || event.is_read_closed() || event.is_error() {
                s.receive(slot, now);
            }
        }
        s.run_jobs();
        for slot in std::mem::take(&mut s.active) {
            if s.conns[slot].is_some() {
                s.pack(slot);
                s.flush(slot);
                if s.conn(slot).dead {
                    s.close(slot);
                }
            }
        }
        // Every round, because the poller only reports a new connection once, and one that couldn't
        // be accepted (too many open files) has to be tried again.
        s.accept(&listener, &poll, now);
        if now - swept > SWEEP {
            swept = now;
            for slot in 0..s.conns.len() {
                if s.conns[slot].as_ref().is_some_and(|c| now - c.seen > IDLE) {
                    s.close(slot);
                }
            }
        }
    }
}

impl Server {
    fn conn(&mut self, slot: usize) -> &mut Conn {
        self.conns[slot].as_mut().expect("an open connection")
    }

    fn accept(&mut self, listener: &TcpListener, poll: &Poll, now: Instant) {
        while let Ok((mut stream, _)) = listener.accept() {
            let _ = stream.set_nodelay(true);
            let slot = self.free.pop().unwrap_or_else(|| {
                self.conns.push(None);
                self.conns.len() - 1
            });
            if poll.registry().register(&mut stream, Token(slot), Interest::READABLE | Interest::WRITABLE).is_err() {
                self.free.push(slot);
                continue;
            }
            self.conns[slot] = Some(Conn {
                stream,
                rx: Vec::new(),
                tx: Vec::new(),
                sent: 0,
                websocket: false,
                closing: false,
                dead: false,
                seen: now,
                subs: Vec::new(),
                partial: Vec::new(),
                results: Vec::new(),
            });
        }
    }

    fn close(&mut self, slot: usize) {
        if let Some(conn) = self.conns[slot].take() {
            for sub in conn.subs {
                self.hub.unwatch(sub.query, slot, &sub.id);
            }
            self.free.push(slot);
        }
    }

    fn drop_conn(&mut self, slot: usize) {
        self.conn(slot).dead = true;
        self.active.push(slot);
    }

    fn receive(&mut self, slot: usize, now: Instant) {
        let Some(c) = self.conns.get_mut(slot).and_then(Option::as_mut) else { return };
        if c.dead || c.closing {
            return;
        }
        // A few reads per round, so one busy client can't hold up the others.
        let mut gone = false;
        let mut reads = 0;
        loop {
            if reads == 4 {
                self.unread.push(slot);
                break;
            }
            reads += 1;
            match c.stream.read(&mut self.buffer) {
                Ok(0) => {
                    gone = true;
                    break;
                }
                Ok(n) => {
                    c.seen = now;
                    c.rx.extend_from_slice(&self.buffer[..n]);
                }
                Err(e) if e.kind() == ErrorKind::WouldBlock => break,
                Err(e) if e.kind() == ErrorKind::Interrupted => {}
                Err(_) => {
                    gone = true;
                    break;
                }
            }
        }
        if gone {
            return self.drop_conn(slot);
        }
        let rx = std::mem::take(&mut c.rx);
        let mut at = 0;
        while !self.conn(slot).dead && !self.conn(slot).closing {
            let used = if self.conn(slot).websocket { self.next_frame(slot, &rx[at..]) } else { self.next_request(slot, &rx[at..]) };
            if used == 0 {
                break;
            }
            at += used;
        }
        // Keep only what's left.
        self.conn(slot).rx = match at {
            0 => rx,
            _ if at == rx.len() => Vec::new(),
            _ => rx[at..].to_vec(),
        };
    }

    // ---------- HTTP ----------

    fn respond(&mut self, slot: usize, status: &str, body: &[&str]) {
        let length: usize = body.iter().map(|b| b.len()).sum();
        let tx = &mut self.conn(slot).tx;
        let _ = write!(tx, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {length}\r\n\r\n");
        for part in body {
            tx.extend_from_slice(part.as_bytes());
        }
        self.active.push(slot);
    }

    fn refuse(&mut self, slot: usize, status: &str, message: &str) {
        self.respond(slot, status, &["{\"status\":\"error\",\"errorMessage\":\"", message, "\"}"]);
    }

    /// Handles one request, if all of it has arrived. Returns how many bytes it took.
    fn next_request(&mut self, slot: usize, data: &[u8]) -> usize {
        let mut headers = [httparse::EMPTY_HEADER; 64];
        let mut request = httparse::Request::new(&mut headers);
        let head = match request.parse(&data[..data.len().min(MAX_HEAD)]) {
            Ok(httparse::Status::Complete(n)) => n,
            Ok(httparse::Status::Partial) if data.len() < MAX_HEAD => return 0,
            _ => {
                self.drop_conn(slot);
                return 0;
            }
        };
        let get = request.method == Some("GET");
        let path = request.path.unwrap_or("");
        let header = |name: &str| request.headers.iter().find(|h| h.name.eq_ignore_ascii_case(name)).map(|h| h.value);

        if get && path == "/api/sync" {
            match header("sec-websocket-key") {
                Some(key) => {
                    let accept = ws::accept_key(key);
                    let c = self.conn(slot);
                    c.websocket = true;
                    let _ = write!(
                        c.tx,
                        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
                    );
                    self.active.push(slot);
                }
                None => self.refuse(slot, "400 Bad Request", "Expected a WebSocket upgrade."),
            }
            return head;
        }

        let length = match header("content-length") {
            Some(v) => std::str::from_utf8(v).ok().and_then(|v| v.trim().parse().ok()).unwrap_or(usize::MAX),
            None => 0,
        };
        if length > MAX_BODY || header("transfer-encoding").is_some() {
            // What follows can't be told apart from the next request.
            self.refuse(slot, "413 Payload Too Large", "The body must be at most 1 MB, sent with Content-Length.");
            self.conn(slot).closing = true;
            return 0;
        }
        let Some(body) = data.get(head..head + length) else { return 0 };
        let what = if path == "/api/query" { What::HttpCached } else { What::Http };
        if get && path == "/api/health" {
            let body = format!("{{\"ok\":true,\"functions\":6,\"subscriptions\":{},\"deployment\":null}}", self.hub.watched);
            self.respond(slot, "200 OK", &[&body]);
        } else if !get && matches!(path, "/api/query" | "/api/mutation" | "/api/run") {
            match serde_json::from_slice::<HttpCall>(body) {
                Ok(call) => self.jobs.push(Job {
                    slot,
                    what,
                    mutation: path == "/api/mutation" || (path == "/api/run" && is_mutation(&call.path)),
                    id: "".into(),
                    path: call.path.into_owned(),
                    args: raw(call.args, "{}"),
                }),
                Err(_) => {
                    self.refuse(slot, "400 Bad Request", "Body must be JSON: { \\\"path\\\": \\\"messages:list\\\", \\\"args\\\": {} }")
                }
            }
        } else {
            self.refuse(slot, "404 Not Found", "Unknown endpoint.");
        }
        head + length
    }

    // ---------- WebSocket ----------

    /// Handles one frame, if all of it has arrived. Returns how many bytes it took.
    fn next_frame(&mut self, slot: usize, data: &[u8]) -> usize {
        let frame = match ws::read(data, MAX_BODY) {
            Ok(Some(frame)) => frame,
            Ok(None) => return 0,
            Err(()) => {
                self.drop_conn(slot);
                return 0;
            }
        };
        let c = self.conns[slot].as_mut().expect("an open connection");
        match frame.opcode {
            ws::PING => {
                ws::write(&mut c.tx, ws::PONG, &frame.payload);
                self.active.push(slot);
            }
            ws::PONG => {}
            ws::CLOSE => {
                ws::write(&mut c.tx, ws::CLOSE, &1000u16.to_be_bytes());
                c.closing = true;
                self.active.push(slot);
            }
            _ if c.partial.len() + frame.payload.len() > MAX_BODY => self.drop_conn(slot),
            _ if frame.last && c.partial.is_empty() => self.message(slot, &frame.payload),
            _ => {
                c.partial.extend(frame.payload);
                if frame.last {
                    let whole = std::mem::take(&mut c.partial);
                    self.message(slot, &whole);
                }
            }
        }
        frame.size
    }

    fn message(&mut self, slot: usize, bytes: &[u8]) {
        // Like onebase, ignore what isn't a message this server knows.
        let Ok(m) = serde_json::from_slice::<Message>(bytes) else { return };
        let (what, id) = match &*m.r#type {
            "auth" => {
                // There are no accounts here: everyone is anonymous.
                self.conn(slot).results.push("{\"type\":\"auth\",\"ok\":true,\"identity\":null}".into());
                self.active.push(slot);
                return;
            }
            "sub" => (What::Sub, m.id),
            "unsub" => (What::Unsub, m.id),
            "call" => (What::Call, m.request_id),
            _ => return,
        };
        let path = match m.path {
            Some(path) => path.into_owned(),
            None if what == What::Unsub => String::new(),
            None => return,
        };
        let mutation = what == What::Call && m.kind.as_deref() != Some("query");
        self.jobs.push(Job { slot, what, mutation, id: raw(id, "null").into(), path, args: raw(m.args, "{}") });
    }

    // ---------- Running ----------

    /// Runs this round's mutations and commits them, sends out what they changed, then reads.
    fn run_jobs(&mut self) {
        if self.jobs.is_empty() {
            return;
        }
        let jobs = std::mem::take(&mut self.jobs);
        let mut answers: Vec<Option<Rc<str>>> = vec![None; jobs.len()];
        if jobs.iter().any(|j| j.mutation) {
            let mut writes = Vec::new();
            let done = self.store.run("BEGIN IMMEDIATE").and_then(|()| {
                for (job, answer) in jobs.iter().zip(&mut answers).filter(|(job, _)| job.mutation) {
                    *answer = Some(self.mutate(job, &mut writes)?);
                }
                self.store.run("COMMIT")
            });
            match done {
                Ok(()) => {
                    for q in self.hub.settle(&self.store, &writes) {
                        self.mark_changed(q);
                    }
                }
                Err(e) => {
                    // Nothing was saved, so nobody may be told that it was.
                    self.store.abandon();
                    let failed = failure("commit", e.into());
                    for (_, answer) in jobs.iter().zip(&mut answers).filter(|(job, _)| job.mutation) {
                        *answer = Some(failed.clone());
                    }
                }
            }
        }
        // In the order they arrived, since answers over HTTP have to be.
        for (job, answer) in jobs.iter().zip(answers) {
            let tail = answer.unwrap_or_else(|| self.read(job));
            self.deliver(job, &tail);
        }
    }

    /// Runs one mutation in a savepoint of its own. Fails only if the whole transaction has to.
    fn mutate(&mut self, job: &Job, writes: &mut Vec<String>) -> rusqlite::Result<Rc<str>> {
        let mut ctx = Ctx::default();
        let mut out = String::from("\"ok\":true,\"value\":");
        self.store.run("SAVEPOINT one")?;
        if let Err(e) = run_mutation(&mut self.store, &mut ctx, &job.path, &job.args, &mut out) {
            self.store.run("ROLLBACK TO one")?;
            self.store.run("RELEASE one")?;
            return Ok(failure(&job.path, e));
        }
        self.store.run("RELEASE one")?;
        for w in ctx.writes {
            if !writes.contains(&w) {
                writes.push(w);
            }
        }
        out.push('}');
        Ok(out.into())
    }

    fn read(&mut self, job: &Job) -> Rc<str> {
        match job.what {
            What::HttpCached => self.hub.cached(&self.store, &job.path, &job.args),
            What::Http | What::Call => answer(&self.store, &job.path, &job.args).0,
            What::Unsub => {
                self.unsubscribe(job);
                "".into()
            }
            What::Sub => {
                // The same number again replaces the subscription.
                self.unsubscribe(job);
                let query = self.hub.watch(&self.store, job.slot, job.id.clone(), &job.path, &job.args);
                self.conn(job.slot).subs.push(Sub { id: job.id.clone(), query, changed: true });
                self.hub.query(query).tail.clone()
            }
        }
    }

    fn unsubscribe(&mut self, job: &Job) {
        let c = self.conn(job.slot);
        if let Some(at) = c.subs.iter().position(|s| s.id == job.id) {
            let sub = c.subs.remove(at);
            self.hub.unwatch(sub.query, job.slot, &sub.id);
        }
    }

    fn deliver(&mut self, job: &Job, tail: &str) {
        match job.what {
            What::Unsub | What::Sub => {}
            What::Call => self.conn(job.slot).results.push(format!("{{\"type\":\"result\",\"requestId\":{},{tail}", job.id)),
            What::Http | What::HttpCached => match tail.strip_prefix("\"ok\":true,") {
                Some(value) => self.respond(job.slot, "200 OK", &["{\"status\":\"success\",", value]),
                None => {
                    let message = tail.strip_prefix("\"ok\":false,\"error\":").unwrap_or("\"Server Error\"}");
                    self.respond(job.slot, "400 Bad Request", &["{\"status\":\"error\",\"errorMessage\":", message]);
                }
            },
        }
        self.active.push(job.slot);
    }

    /// Marks a query's new result for everyone watching it.
    fn mark_changed(&mut self, q: usize) {
        for w in &self.hub.query(q).watchers {
            let c = self.conns[w.slot].as_mut().expect("watchers are connected");
            for sub in c.subs.iter_mut().filter(|s| s.query == q) {
                sub.changed = true;
            }
            self.active.push(w.slot);
        }
    }

    // ---------- Sending ----------

    /// Turns this round's answers and changed queries into messages. An answer and the updates it
    /// caused go out as one.
    fn pack(&mut self, slot: usize) {
        let c = self.conns[slot].as_mut().expect("an open connection");
        let results = std::mem::take(&mut c.results);
        // A client that's behind gets its updates once it has caught up.
        let ready = c.tx.len() - c.sent <= BEHIND;
        let changed = if ready { c.subs.iter().filter(|s| s.changed).count() } else { 0 };
        if changed == 0 || results.is_empty() || results[0].starts_with("{\"type\":\"auth\"") {
            for message in &results {
                ws::write(&mut c.tx, ws::TEXT, message.as_bytes());
            }
            if changed > 0 {
                push_updates(c, &self.hub);
            }
            return;
        }
        let updates: usize = c.subs.iter().filter(|s| s.changed).map(|s| update_len(s, &self.hub)).sum();
        let answers: usize = results.iter().map(String::len).sum();
        let commas = changed - 1 + results.len() - 1;
        ws::start(&mut c.tx, ws::TEXT, TRANSITION.len() + updates + RESULTS.len() + answers + commas + 2);
        c.tx.extend(TRANSITION.as_bytes());
        for (i, sub) in c.subs.iter_mut().filter(|s| s.changed).enumerate() {
            sub.changed = false;
            if i > 0 {
                c.tx.push(b',');
            }
            push_update(&mut c.tx, sub, &self.hub);
        }
        c.tx.extend(RESULTS.as_bytes());
        for (i, result) in results.iter().enumerate() {
            if i > 0 {
                c.tx.push(b',');
            }
            c.tx.extend(result.as_bytes());
        }
        c.tx.extend(b"]}");
    }

    fn flush(&mut self, slot: usize) {
        let c = self.conns[slot].as_mut().expect("an open connection");
        loop {
            while c.sent < c.tx.len() {
                match c.stream.write(&c.tx[c.sent..]) {
                    Ok(n) => c.sent += n,
                    Err(e) if e.kind() == ErrorKind::Interrupted => {}
                    Err(e) if e.kind() == ErrorKind::WouldBlock => {
                        // The poller says when there's room again.
                        c.dead |= c.tx.len() - c.sent > MAX_UNSENT;
                        return;
                    }
                    Err(_) => {
                        c.dead = true;
                        return;
                    }
                }
            }
            // An idle connection keeps no buffer: with thousands of them, that's most of the memory.
            c.sent = 0;
            c.tx = Vec::new();
            // It has caught up: send what it missed.
            push_updates(c, &self.hub);
            if c.tx.is_empty() {
                c.dead |= c.closing;
                return;
            }
        }
    }
}

const UPDATE: &str = "{\"type\":\"update\",\"id\":";
const TRANSITION: &str = "{\"type\":\"transition\",\"updates\":[";
const RESULTS: &str = "],\"results\":[";

fn update_len(sub: &Sub, hub: &Hub) -> usize {
    UPDATE.len() + sub.id.len() + 1 + hub.query(sub.query).tail.len()
}

fn push_update(tx: &mut Vec<u8>, sub: &Sub, hub: &Hub) {
    tx.extend(UPDATE.as_bytes());
    tx.extend(sub.id.as_bytes());
    tx.push(b',');
    tx.extend(hub.query(sub.query).tail.as_bytes());
}

/// Sends every changed query as a message of its own.
fn push_updates(c: &mut Conn, hub: &Hub) {
    for sub in c.subs.iter_mut().filter(|s| s.changed) {
        sub.changed = false;
        ws::start(&mut c.tx, ws::TEXT, update_len(sub, hub));
        push_update(&mut c.tx, sub, hub);
    }
}
