//! Live queries, and the cache of repeated ones. Everyone asking for the same query and arguments
//! shares one result, and a commit re-runs or forgets only what read something it wrote.

use crate::functions::{Error, run_query};
use crate::store::{Ctx, Store};
use std::collections::HashMap;
use std::rc::Rc;

/// Results kept for `/api/query` while nobody is subscribed to them.
const MAX_CACHED: usize = 1000;

pub struct Watcher {
    pub slot: usize,
    /// The client's own number for the subscription, as it sent it.
    pub id: Rc<str>,
}

pub struct Query {
    path: String,
    args: String,
    key: String,
    reads: Vec<String>,
    /// The end of the answer, from `"ok"` on.
    pub tail: Rc<str>,
    pub watchers: Vec<Watcher>,
    dirty: bool,
}

#[derive(Default)]
pub struct Hub {
    queries: Vec<Option<Query>>,
    free: Vec<usize>,
    by_key: HashMap<String, usize>,
    by_read: HashMap<String, Vec<usize>>,
    dirty: Vec<usize>,
    /// How many different queries are being watched.
    pub watched: usize,
}

/// Runs a query. Returns the end of its answer, and what it read.
pub fn answer(store: &Store, path: &str, args: &str) -> (Rc<str>, Vec<String>) {
    let mut ctx = Ctx::default();
    let mut out = String::from("\"ok\":true,\"value\":");
    if let Err(e) = run_query(store, &mut ctx, path, args, &mut out) {
        return (failure(path, e), ctx.reads);
    }
    out.push('}');
    (out.into(), ctx.reads)
}

/// Shows the client an app error, and only the log anything else.
pub fn failure(path: &str, e: Error) -> Rc<str> {
    let message = match e {
        Error::App(message) => message,
        Error::Sql(e) => {
            eprintln!("{path}: {e}");
            "Server Error".into()
        }
    };
    format!("\"ok\":false,\"error\":{}}}", serde_json::Value::from(message)).into()
}

impl Hub {
    pub fn query(&self, q: usize) -> &Query {
        self.queries[q].as_ref().expect("a query in use")
    }

    fn at(&mut self, q: usize) -> &mut Query {
        self.queries[q].as_mut().expect("a query in use")
    }

    /// The query's place, running it unless its result is already known.
    fn ensure(&mut self, store: &Store, path: &str, args: &str) -> usize {
        let key = format!("{path}|{args}");
        if let Some(&q) = self.by_key.get(&key) {
            return q;
        }
        let (tail, reads) = answer(store, path, args);
        let fresh =
            Query { path: path.into(), args: args.into(), key: key.clone(), reads: Vec::new(), tail, watchers: Vec::new(), dirty: false };
        let q = self.free.pop().unwrap_or(self.queries.len());
        if q == self.queries.len() {
            self.queries.push(Some(fresh));
        } else {
            self.queries[q] = Some(fresh);
        }
        self.by_key.insert(key, q);
        self.file(q, reads);
        q
    }

    /// The answer to a query nobody has to be subscribed to.
    pub fn cached(&mut self, store: &Store, path: &str, args: &str) -> Rc<str> {
        if self.by_key.len() - self.watched >= MAX_CACHED {
            for q in 0..self.queries.len() {
                if self.queries[q].as_ref().is_some_and(|x| x.watchers.is_empty()) {
                    self.forget(q);
                }
            }
        }
        let q = self.ensure(store, path, args);
        let tail = self.query(q).tail.clone();
        // An error, or something no write will ever change, isn't worth remembering.
        if self.query(q).watchers.is_empty() && (self.query(q).reads.is_empty() || !tail.starts_with("\"ok\":true")) {
            self.forget(q);
        }
        tail
    }

    pub fn watch(&mut self, store: &Store, slot: usize, id: Rc<str>, path: &str, args: &str) -> usize {
        let q = self.ensure(store, path, args);
        if self.query(q).watchers.is_empty() {
            self.watched += 1;
        }
        self.at(q).watchers.push(Watcher { slot, id });
        q
    }

    pub fn unwatch(&mut self, q: usize, slot: usize, id: &str) {
        let query = self.at(q);
        query.watchers.retain(|w| w.slot != slot || *w.id != *id);
        if query.watchers.is_empty() {
            self.watched -= 1;
            self.forget(q);
        }
    }

    fn forget(&mut self, q: usize) {
        self.unfile(q);
        if let Some(query) = self.queries[q].take() {
            self.by_key.remove(&query.key);
            self.free.push(q);
        }
    }

    fn file(&mut self, q: usize, reads: Vec<String>) {
        for r in &reads {
            match self.by_read.get_mut(r) {
                Some(list) => list.push(q),
                None => drop(self.by_read.insert(r.clone(), vec![q])),
            }
        }
        self.at(q).reads = reads;
    }

    fn unfile(&mut self, q: usize) {
        for r in std::mem::take(&mut self.at(q).reads) {
            if let Some(list) = self.by_read.get_mut(&r) {
                list.retain(|&at| at != q);
                if list.is_empty() {
                    self.by_read.remove(&r);
                }
            }
        }
    }

    /// After a commit: runs every watched query that read any of `writes` once, and returns those
    /// whose result changed.
    pub fn settle(&mut self, store: &Store, writes: &[String]) -> Vec<usize> {
        let mut unwatched = Vec::new();
        for w in writes {
            for &q in self.by_read.get(w).into_iter().flatten() {
                let Some(query) = self.queries[q].as_mut() else { continue };
                if !std::mem::replace(&mut query.dirty, true) {
                    if query.watchers.is_empty() { unwatched.push(q) } else { self.dirty.push(q) }
                }
            }
        }
        for q in unwatched {
            self.forget(q);
        }
        let mut dirty = std::mem::take(&mut self.dirty);
        dirty.retain(|&q| {
            let (tail, reads) = answer(store, &self.query(q).path, &self.query(q).args);
            self.at(q).dirty = false;
            if reads != self.query(q).reads {
                self.unfile(q);
                self.file(q, reads);
            }
            let changed = tail != self.query(q).tail;
            self.at(q).tail = tail;
            changed
        });
        dirty
    }
}
