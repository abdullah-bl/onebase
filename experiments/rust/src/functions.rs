//! The app's functions, ported by hand from TypeScript. In onebase these are its users' files.

use crate::store::{CHANNELS, Ctx, MESSAGES, Store};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;

pub enum Error {
    /// The client may see this message.
    App(String),
    Sql(rusqlite::Error),
}

impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Error {
        Error::Sql(e)
    }
}

fn refuse<T>(message: &str) -> Result<T, Error> {
    Err(Error::App(message.into()))
}

#[derive(Serialize)]
struct Channel<'a> {
    name: &'a str,
}

#[derive(Serialize, Deserialize)]
struct Message<'a> {
    #[serde(borrow)]
    channel: Cow<'a, str>,
    #[serde(borrow)]
    author: Cow<'a, str>,
    #[serde(borrow)]
    body: Cow<'a, str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    likes: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NoArgs {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct InChannel<'a> {
    #[serde(borrow)]
    channel: Cow<'a, str>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Named<'a> {
    #[serde(borrow)]
    name: Cow<'a, str>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WithId<'a> {
    #[serde(borrow)]
    id: Cow<'a, str>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Send<'a> {
    #[serde(borrow)]
    channel: Cow<'a, str>,
    #[serde(borrow)]
    author: Cow<'a, str>,
    #[serde(borrow)]
    body: Cow<'a, str>,
}

fn args<'a, T: Deserialize<'a>>(json: &'a str) -> Result<T, Error> {
    // serde also takes a list for a struct.
    if !json.trim_start().starts_with('{') {
        return refuse("Arguments must be an object.");
    }
    serde_json::from_str(json).map_err(|e| Error::App(format!("Invalid arguments: {e}")))
}

fn json<T: Serialize>(value: &T) -> String {
    serde_json::to_string(value).expect("plain data always encodes")
}

pub fn is_mutation(path: &str) -> bool {
    matches!(path, "channels:getOrCreate" | "messages:send" | "messages:like")
}

/// Runs a query and appends its value, as JSON, to `out`.
pub fn run_query(store: &Store, ctx: &mut Ctx, path: &str, input: &str, out: &mut String) -> Result<(), Error> {
    match path {
        "messages:list" => {
            let a: InChannel = args(input)?;
            store.newest(ctx, &MESSAGES, &a.channel, 50, out)?;
        }
        "channels:list" => {
            let _: NoArgs = args(input)?;
            store.all(ctx, &CHANNELS, out)?;
        }
        "bench:ping" => {
            let _: NoArgs = args(input)?;
            out.push_str("\"pong\"");
        }
        _ => return refuse(&format!("Unknown query \"{path}\".")),
    }
    Ok(())
}

/// Runs a mutation inside the caller's transaction and appends its value, as JSON, to `out`.
pub fn run_mutation(store: &mut Store, ctx: &mut Ctx, path: &str, input: &str, out: &mut String) -> Result<(), Error> {
    match path {
        "messages:send" => {
            let a: Send = args(input)?;
            let body = a.body.trim();
            if body.is_empty() {
                return refuse("Message can't be empty");
            }
            let doc = json(&Message { channel: Cow::Borrowed(&a.channel), author: a.author, body: body.into(), likes: None });
            let id = store.insert(ctx, &MESSAGES, &a.channel, &doc)?;
            out.push_str(&json(&id));
        }
        "messages:like" => {
            let a: WithId = args(input)?;
            let Some(doc) = store.get(ctx, &MESSAGES, &a.id)? else { return refuse("Message not found") };
            let Ok(mut m) = serde_json::from_str::<Message>(&doc) else { return refuse("Message can't be read") };
            m.likes = Some(m.likes.unwrap_or(0) + 1);
            store.replace(ctx, &MESSAGES, &m.channel, &a.id, &json(&m))?;
            out.push_str("null");
        }
        "channels:getOrCreate" => {
            let a: Named = args(input)?;
            let id = match store.find(ctx, &CHANNELS, &a.name)? {
                Some(id) => id,
                None => store.insert(ctx, &CHANNELS, &a.name, &json(&Channel { name: &a.name }))?,
            };
            out.push_str(&json(&id));
        }
        _ => return refuse(&format!("Unknown mutation \"{path}\".")),
    }
    Ok(())
}
