//! Documents in SQLite, in the layout onebase uses, so either server can open the other's file.

use rusqlite::{Connection, OptionalExtension, Row as SqlRow, params};
use std::time::{SystemTime, UNIX_EPOCH};

const SCHEMA: &str = "
PRAGMA auto_vacuum = INCREMENTAL;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL; -- as onebase: a power cut can lose the last few commits, a crash can't
PRAGMA mmap_size = 268435456;
CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY, tbl TEXT NOT NULL, ct REAL NOT NULL, doc TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS documents_by_creation_time ON documents(tbl, ct, id);
CREATE INDEX IF NOT EXISTS \"cl_channels__by_name\" ON documents(json_extract(doc, '$.name'), ct, id) WHERE tbl = 'channels';
CREATE INDEX IF NOT EXISTS \"cl_messages__by_channel\" ON documents(json_extract(doc, '$.channel'), ct, id) WHERE tbl = 'messages';
";

/// A table with one index.
pub struct Table {
    pub name: &'static str,
    all: &'static str,
    newest: &'static str,
}

pub const CHANNELS: Table = Table {
    name: "channels",
    all: "SELECT id, ct, doc FROM documents WHERE tbl = 'channels' ORDER BY ct, id",
    newest: "SELECT id, ct, doc FROM documents WHERE tbl = 'channels' AND json_extract(doc, '$.name') = ? ORDER BY ct DESC, id DESC LIMIT ?",
};
pub const MESSAGES: Table = Table {
    name: "messages",
    all: "SELECT id, ct, doc FROM documents WHERE tbl = 'messages' ORDER BY ct, id",
    newest: "SELECT id, ct, doc FROM documents WHERE tbl = 'messages' AND json_extract(doc, '$.channel') = ? ORDER BY ct DESC, id DESC LIMIT ?",
};

/// What one function call read and wrote: whole tables, index keys and single documents.
#[derive(Default)]
pub struct Ctx {
    pub reads: Vec<String>,
    pub writes: Vec<String>,
}

fn note(keys: &mut Vec<String>, key: String) {
    if !keys.contains(&key) {
        keys.push(key);
    }
}

fn table_key(t: &Table) -> String {
    format!("t|{}", t.name)
}
fn index_key(t: &Table, key: &str) -> String {
    format!("k|{}|{key}", t.name)
}
fn id_key(id: &str) -> String {
    format!("i|{id}")
}

pub struct Store {
    db: Connection,
    last_ct: f64,
    random: Vec<u8>,
}

impl Store {
    pub fn open(path: &str) -> rusqlite::Result<Store> {
        let db = Connection::open(path)?;
        db.set_prepared_statement_cache_capacity(64);
        db.busy_timeout(std::time::Duration::from_secs(5))?;
        db.execute_batch(SCHEMA)?;
        // Start after the newest document, so the clock going back can't repeat a creation time.
        let last_ct = db.query_row("SELECT coalesce(max(ct), 0) FROM documents", [], |r| r.get(0))?;
        Ok(Store { db, last_ct, random: Vec::new() })
    }

    /// Runs one statement that takes no parameters, such as BEGIN.
    pub fn run(&self, sql: &str) -> rusqlite::Result<()> {
        self.db.prepare_cached(sql)?.execute([]).map(|_| ())
    }

    /// Ends a failed transaction, unless SQLite already has.
    pub fn abandon(&self) {
        if !self.db.is_autocommit() {
            let _ = self.run("ROLLBACK");
        }
    }

    /// 16 random characters, then 4 that say which table the id belongs to.
    fn new_id(&mut self, t: &Table) -> String {
        const ALPHABET: &[u8; 32] = b"0123456789abcdefghjkmnpqrstvwxyz";
        if self.random.is_empty() {
            self.random = vec![0; 1024];
            getrandom::fill(&mut self.random).expect("the system has random bytes");
        }
        let at = self.random.len() - 16;
        let mut id: String = self.random.drain(at..).map(|b| ALPHABET[(b & 31) as usize] as char).collect();
        let mut hash = t.name.bytes().fold(0x811c9dc5u32, |h, b| (h ^ b as u32).wrapping_mul(0x01000193));
        for _ in 0..4 {
            id.push(ALPHABET[(hash & 31) as usize] as char);
            hash >>= 5;
        }
        id
    }

    /// Milliseconds since 1970, always later than the last one.
    fn next_ct(&mut self) -> f64 {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0.0, |d| d.as_micros() as f64 / 1000.0);
        self.last_ct = if now > self.last_ct { now } else { self.last_ct + 0.001 };
        self.last_ct
    }

    pub fn insert(&mut self, ctx: &mut Ctx, t: &Table, key: &str, doc: &str) -> rusqlite::Result<String> {
        let id = self.new_id(t);
        let ct = self.next_ct();
        self.db.prepare_cached("INSERT INTO documents (id, tbl, ct, doc) VALUES (?, ?, ?, ?)")?.execute(params![id, t.name, ct, doc])?;
        wrote(ctx, t, key, &id);
        Ok(id)
    }

    /// Replaces a document whose indexed field, `key`, stays the same.
    pub fn replace(&self, ctx: &mut Ctx, t: &Table, key: &str, id: &str, doc: &str) -> rusqlite::Result<()> {
        self.db.prepare_cached("UPDATE documents SET doc = ? WHERE id = ?")?.execute(params![doc, id])?;
        wrote(ctx, t, key, id);
        Ok(())
    }

    pub fn get(&self, ctx: &mut Ctx, t: &Table, id: &str) -> rusqlite::Result<Option<String>> {
        note(&mut ctx.reads, id_key(id));
        self.db
            .prepare_cached("SELECT doc FROM documents WHERE id = ? AND tbl = ?")?
            .query_row(params![id, t.name], |r| r.get(0))
            .optional()
    }

    /// The id of the newest document whose indexed field is `key`.
    pub fn find(&self, ctx: &mut Ctx, t: &Table, key: &str) -> rusqlite::Result<Option<String>> {
        note(&mut ctx.reads, index_key(t, key));
        self.db.prepare_cached(t.newest)?.query_row(params![key, 1], |r| r.get(0)).optional()
    }

    /// Appends the newest `limit` documents whose indexed field is `key`, oldest first, as a JSON array.
    pub fn newest(&self, ctx: &mut Ctx, t: &Table, key: &str, limit: u32, out: &mut String) -> rusqlite::Result<()> {
        note(&mut ctx.reads, index_key(t, key));
        let mut statement = self.db.prepare_cached(t.newest)?;
        let mut rows = statement.query(params![key, limit])?;
        // SQLite hands them over newest first: write them in that order, then copy them out backwards.
        let mut text = String::new();
        let mut ends = Vec::with_capacity(limit as usize);
        while let Some(row) = rows.next()? {
            write_row(row, &mut text)?;
            ends.push(text.len());
        }
        out.reserve(text.len() + ends.len() + 2);
        out.push('[');
        for i in (0..ends.len()).rev() {
            out.push_str(&text[if i == 0 { 0 } else { ends[i - 1] }..ends[i]]);
            if i > 0 {
                out.push(',');
            }
        }
        out.push(']');
        Ok(())
    }

    /// Appends every document of a table, oldest first, as a JSON array.
    pub fn all(&self, ctx: &mut Ctx, t: &Table, out: &mut String) -> rusqlite::Result<()> {
        note(&mut ctx.reads, table_key(t));
        let mut statement = self.db.prepare_cached(t.all)?;
        let mut rows = statement.query([])?;
        out.push('[');
        let mut first = true;
        while let Some(row) = rows.next()? {
            if !std::mem::take(&mut first) {
                out.push(',');
            }
            write_row(row, out)?;
        }
        out.push(']');
        Ok(())
    }
}

fn wrote(ctx: &mut Ctx, t: &Table, key: &str, id: &str) {
    note(&mut ctx.writes, table_key(t));
    note(&mut ctx.writes, index_key(t, key));
    note(&mut ctx.writes, id_key(id));
}

/// Appends a document as clients see it: `_id` and `_creationTime` come first.
fn write_row(row: &SqlRow, out: &mut String) -> rusqlite::Result<()> {
    use std::fmt::Write;
    let id = row.get_ref(0)?.as_str()?;
    let ct: f64 = row.get(1)?;
    let doc = row.get_ref(2)?.as_str()?;
    let _ = write!(out, "{{\"_id\":\"{id}\",\"_creationTime\":");
    // Times are whole microseconds, which are much quicker to write than any other fraction.
    let us = (ct * 1000.0).round() as i64;
    let _ = match us % 1000 {
        _ if ct < 0.0 || us as f64 / 1000.0 != ct => write!(out, "{ct}"),
        0 => write!(out, "{}", us / 1000),
        rest => write!(out, "{}.{rest:03}", us / 1000),
    };
    if doc.len() > 2 {
        out.push(',');
        out.push_str(&doc[1..]);
    } else {
        out.push('}');
    }
    Ok(())
}
