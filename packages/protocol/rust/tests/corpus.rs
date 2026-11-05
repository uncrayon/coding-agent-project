use std::fs;
use std::path::{Path, PathBuf};

use alethio_protocol::corpus::{parse_as, variants};
use alethio_protocol::{ParseErrorCode, parse_cp_to_node, parse_node_to_cp};

fn fixtures(kind: &str) -> Vec<(String, PathBuf)> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures").join(kind);
    let mut out = Vec::new();
    for dir in fs::read_dir(&root).unwrap() {
        let dir = dir.unwrap().path();
        let variant = dir.file_name().unwrap().to_str().unwrap().to_owned();
        for f in fs::read_dir(&dir).unwrap() {
            out.push((variant.clone(), f.unwrap().path()));
        }
    }
    out.sort();
    out
}

#[test]
fn valid_fixtures_parse_as_their_variant_and_round_trip() {
    let all = fixtures("valid");
    assert!(all.len() >= variants().len());
    for (variant, path) in all {
        let text = fs::read_to_string(&path).unwrap();
        let (got, value) = parse_as(&variant, &text).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
        assert_eq!(got, variant, "{}", path.display());
        // `unknown` is a read-side view of a verbatim stored event; it is never written back,
        // and re-reading it wraps it again, so it has no round trip.
        if value.to_string().contains(r#""type":"unknown""#) {
            continue;
        }
        let (again, value2) = parse_as(&variant, &value.to_string()).unwrap();
        assert_eq!((again, value2), (got, value), "round trip of {}", path.display());
    }
}

#[test]
fn invalid_fixtures_are_rejected_with_the_named_code() {
    for (variant, path) in fixtures("invalid") {
        let text = fs::read_to_string(&path).unwrap();
        let stem = path.file_stem().unwrap().to_str().unwrap();
        let expected = stem.split_once('@').map_or("malformed", |(_, c)| c);
        let err = parse_as(&variant, &text).expect_err(&path.display().to_string());
        let code = serde_json::to_value(err.code).unwrap();
        assert_eq!(code, expected, "{}: {}", path.display(), err.message);
    }
}

#[test]
fn frames_over_one_mib_are_too_large_in_both_directions() {
    let text = format!(r#"{{"t":"hello","pad":"{}"}}"#, "x".repeat(1 << 20));
    assert_eq!(parse_node_to_cp(&text).unwrap_err().code, ParseErrorCode::TooLarge);
    assert_eq!(parse_cp_to_node(&text).unwrap_err().code, ParseErrorCode::TooLarge);
}
