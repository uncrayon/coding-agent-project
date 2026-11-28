//! The relay's frames, the bridge's end of `apps/compute/src/frames.ts`: byte 0 the type, bytes
//! 1..5 the stream id (big-endian), the rest the payload. Both ends test against
//! `apps/compute/test/frames.json`.

use serde::{Deserialize, Serialize};

pub const WS_OPEN: u8 = 0x01;
pub const WS_OPENED: u8 = 0x02;
pub const WS_TEXT: u8 = 0x03;
pub const WS_BINARY: u8 = 0x04;
pub const WS_CLOSE: u8 = 0x05;
pub const HTTP_HEAD: u8 = 0x10;
pub const HTTP_BODY: u8 = 0x11;
pub const HTTP_END: u8 = 0x12;
pub const HTTP_STATUS: u8 = 0x13;
pub const HTTP_ABORT: u8 = 0x14;
const TYPES: [u8; 10] = [WS_OPEN, WS_OPENED, WS_TEXT, WS_BINARY, WS_CLOSE, HTTP_HEAD, HTTP_BODY, HTTP_END, HTTP_STATUS, HTTP_ABORT];

/// Body chunks, as on the relay's side.
pub const CHUNK: usize = 256 * 1024;

#[derive(Debug, Deserialize)]
pub struct Open {
    pub path: String,
    pub authorization: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct Head {
    pub method: String,
    pub path: String,
    pub headers: Vec<(String, String)>,
}

#[derive(Debug, Serialize)]
pub struct Status {
    pub status: u16,
    pub headers: Vec<(String, String)>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Frame<'a> {
    pub kind: u8,
    pub id: u32,
    pub payload: &'a [u8],
}

pub fn encode(kind: u8, id: u32, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(5 + payload.len());
    out.push(kind);
    out.extend_from_slice(&id.to_be_bytes());
    out.extend_from_slice(payload);
    out
}

pub fn json<T: Serialize>(kind: u8, id: u32, v: &T) -> Vec<u8> {
    encode(kind, id, &serde_json::to_vec(v).expect("serializes"))
}

pub fn decode(b: &[u8]) -> Option<Frame<'_>> {
    if b.len() < 5 || !TYPES.contains(&b[0]) {
        return None;
    }
    Some(Frame { kind: b[0], id: u32::from_be_bytes([b[1], b[2], b[3], b[4]]), payload: &b[5..] })
}

pub fn close(id: u32, code: u16, reason: &str) -> Vec<u8> {
    let reason: String = reason.chars().take(120).collect();
    let mut p = code.to_be_bytes().to_vec();
    p.extend_from_slice(reason.as_bytes());
    encode(WS_CLOSE, id, &p)
}

pub fn close_of(f: &Frame<'_>) -> (u16, String) {
    match f.payload {
        [a, b, rest @ ..] => (u16::from_be_bytes([*a, *b]), String::from_utf8_lossy(rest).into_owned()),
        _ => (1005, String::new()),
    }
}

/// The relay's `forwardable`, checked again here: the node link, and the git proxy.
pub fn forwardable(path: &str, upgrade: bool) -> bool {
    if !path.starts_with('/') || path.contains("..") || path.contains("//") || path.contains('\\') {
        return false;
    }
    let bare = path.split('?').next().unwrap_or_default();
    if upgrade {
        return bare == "/node/connect";
    }
    let Some(rest) = bare.strip_prefix("/git/") else { return false };
    let Some((repo, tail)) = rest.split_once('/') else { return false };
    let ok = |s: &str, slash: bool| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b) || (slash && b == b'/'));
    ok(repo, false) && ok(tail, true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Deserialize)]
    struct Fixture {
        name: String,
        r#type: u8,
        id: u32,
        payload_utf8: String,
        hex: String,
    }

    fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{x:02x}")).collect()
    }

    #[test]
    fn the_relays_fixtures_encode_and_decode_the_same_here() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../compute/test/frames.json");
        let fixtures: Vec<Fixture> = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        assert!(fixtures.len() >= 5);
        for f in fixtures {
            let bytes = encode(f.r#type, f.id, f.payload_utf8.as_bytes());
            assert_eq!(hex(&bytes), f.hex, "{}", f.name);
            let back = decode(&bytes).unwrap();
            assert_eq!((back.kind, back.id, back.payload), (f.r#type, f.id, f.payload_utf8.as_bytes()), "{}", f.name);
        }
    }

    #[test]
    fn short_or_unknown_frames_do_not_decode_and_close_round_trips() {
        assert_eq!(decode(&[1, 0, 0]), None);
        assert_eq!(decode(&[0x7f, 0, 0, 0, 1]), None);
        let c = close(9, 4001, &"é".repeat(200));
        let (code, reason) = close_of(&decode(&c).unwrap());
        assert_eq!((code, reason.chars().count()), (4001, 120));
    }

    #[test]
    fn only_the_node_link_and_the_git_proxy_are_forwarded() {
        assert!(forwardable("/node/connect", true));
        assert!(forwardable("/git/alethio-01J/info/refs?service=git-upload-pack", false));
        assert!(forwardable("/git/alethio-01J/git-receive-pack", false));
        for (p, up) in [("/node/connect", false), ("/git/r/info/refs", true), ("/api/me", false), ("/api/pair/codes", false), ("/git/../api/me", false), ("//x/git/r/y", false), ("/git/r", false), ("/git/r\\x/y", false), ("/git/r x/y", false)] {
            assert!(!forwardable(p, up), "{p} {up}");
        }
    }
}
