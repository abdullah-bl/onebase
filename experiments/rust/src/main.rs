//! An experiment: a small onebase-style server in Rust. See README.md.

mod functions;
mod live;
mod server;
mod store;
mod ws;

use std::net::IpAddr;

/// onebase-rust [port] [database file] [address]
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let port = args.first().map_or(Some(8090), |p| p.parse().ok()).filter(|p| *p != 0);
    let Some(port) = port else {
        eprintln!("Usage: onebase-rust [port] [database file] [address]");
        std::process::exit(2);
    };
    let path = args.get(1).map_or("onebase.sqlite", String::as_str);
    let Ok(address) = args.get(2).map_or("127.0.0.1", String::as_str).parse::<IpAddr>() else {
        eprintln!("Not an IP address: {}", args[2]);
        std::process::exit(2);
    };
    let error = match store::Store::open(path) {
        Ok(store) => server::serve((address, port).into(), store).err().map(|e| e.to_string()),
        Err(e) => Some(format!("{path}: {e}")),
    };
    if let Some(error) = error {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
