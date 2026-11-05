//! Prints one JSON line per fixture: `{ file, ok, variant, value }` or `{ file, ok, code }`.
//! Usage: parse-corpus <file>... where each path ends in `<valid|invalid>/<variant>/<name>.json`.

use serde_json::json;

fn main() {
    for path in std::env::args().skip(1) {
        let variant = std::path::Path::new(&path).parent().and_then(|p| p.file_name()).and_then(|n| n.to_str()).expect("fixture dir");
        let text = std::fs::read_to_string(&path).expect("read fixture");
        let line = match alethio_protocol::corpus::parse_as(variant, &text) {
            Ok((variant, value)) => json!({ "file": path, "ok": true, "variant": variant, "value": value }),
            Err(e) => json!({ "file": path, "ok": false, "code": e.code, "message": e.message }),
        };
        println!("{line}");
    }
}
