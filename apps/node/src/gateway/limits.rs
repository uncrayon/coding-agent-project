//! Request limits the gateway applies before anything goes upstream (M3 §1.12).

/// Query parameters forwarded upstream, as exact `(name, value)` pairs; every other pair is dropped.
pub const QUERY_ALLOW: &[(&str, &str)] = &[("beta", "true")];

/// The upstream query string: the allowlisted pairs of `query`, in their original order.
pub fn allowed_query(query: Option<&str>) -> Option<String> {
    let kept: Vec<&str> = query?
        .split('&')
        .filter(|pair| {
            let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
            QUERY_ALLOW.iter().any(|&(n, v)| n == name && v == value)
        })
        .collect();
    (!kept.is_empty()).then(|| kept.join("&"))
}

#[cfg(test)]
mod tests {
    use super::allowed_query;

    #[test]
    fn only_exact_allowlisted_pairs_survive() {
        assert_eq!(allowed_query(None), None);
        assert_eq!(allowed_query(Some("beta=true")).as_deref(), Some("beta=true"));
        assert_eq!(allowed_query(Some("key=sk-x&beta=true&beta=false&url=http://evil")).as_deref(), Some("beta=true"));
        assert_eq!(allowed_query(Some("beta")), None);
        assert_eq!(allowed_query(Some("Beta=true&beta=TRUE")), None);
    }
}
