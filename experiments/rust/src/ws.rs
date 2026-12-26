//! WebSocket frames, as a server reads and writes them.

use base64::Engine;
use sha1::{Digest, Sha1};

pub const TEXT: u8 = 1;
pub const CLOSE: u8 = 8;
pub const PING: u8 = 9;
pub const PONG: u8 = 10;

pub fn accept_key(key: &[u8]) -> String {
    let mut hash = Sha1::new();
    hash.update(key);
    hash.update(b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
    base64::engine::general_purpose::STANDARD.encode(hash.finalize())
}

pub struct Frame {
    pub last: bool,
    pub opcode: u8,
    pub payload: Vec<u8>,
    /// How many bytes of input it took.
    pub size: usize,
}

/// Reads one frame. `Ok(None)` when all of it hasn't arrived, `Err` when it isn't a client's frame
/// or is over `max` bytes.
pub fn read(data: &[u8], max: usize) -> Result<Option<Frame>, ()> {
    let [first, second, ..] = *data else { return Ok(None) };
    // Clients must mask, and nobody agreed on an extension that uses the reserved bits.
    if first & 0x70 != 0 || second & 0x80 == 0 {
        return Err(());
    }
    let (last, opcode) = (first & 0x80 != 0, first & 15);
    let (len, at) = match second & 127 {
        126 => match data.get(2..4) {
            Some(b) => (u16::from_be_bytes(b.try_into().unwrap()) as u64, 4),
            None => return Ok(None),
        },
        127 => match data.get(2..10) {
            Some(b) => (u64::from_be_bytes(b.try_into().unwrap()), 10),
            None => return Ok(None),
        },
        n => (n as u64, 2),
    };
    if len > max as u64 || (opcode >= 8 && (len > 125 || !last)) {
        return Err(());
    }
    let size = at + 4 + len as usize;
    let Some(rest) = data.get(at..size) else { return Ok(None) };
    let (mask, body) = rest.split_at(4);
    let payload = body.iter().enumerate().map(|(i, b)| b ^ mask[i & 3]).collect();
    Ok(Some(Frame { last, opcode, payload, size }))
}

pub fn write(out: &mut Vec<u8>, opcode: u8, payload: &[u8]) {
    start(out, opcode, payload.len());
    out.extend(payload);
}

/// Starts a frame whose payload is the next `n` bytes.
pub fn start(out: &mut Vec<u8>, opcode: u8, n: usize) {
    out.reserve(n + 10);
    out.push(0x80 | opcode);
    match n {
        n @ 0..126 => out.push(n as u8),
        n @ 126..0x1_0000 => {
            out.push(126);
            out.extend((n as u16).to_be_bytes());
        }
        n => {
            out.push(127);
            out.extend((n as u64).to_be_bytes());
        }
    }
}
