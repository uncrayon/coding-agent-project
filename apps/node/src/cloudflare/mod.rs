//! Optional Cloudflare compute (docs/CLOUDFLARE-COMPUTE.md): the account credential, the relay
//! bridge and the setup of Cloudflare machines. Nothing here runs unless the user connects an
//! account: `serve` starts the bridge only when a machine is set up and turned on.

pub mod api;
pub mod bridge;
pub mod cli;
pub mod frames;
pub mod keychain;
pub mod setup;
pub mod store;

/// The permission groups the token template asks for (§2.2): Workers Scripts Write, Workers
/// Containers Write, Account Settings Read. IDs from `GET /accounts/{id}/tokens/permission_groups`.
pub const PERMISSIONS: [(&str, &str, &str); 3] = [
    ("e086da7e2179491d91ee5f35b3ca210a", "edit", "Workers Scripts Write"),
    ("bdbcd690c763475a985e8641dddc09f7", "edit", "Workers Containers Write"),
    ("c1fde68c7bcc44588cbb6ddbc16d6480", "read", "Account Settings Read"),
];

/// The dashboard link that pre-fills an account-owned token with exactly [`PERMISSIONS`].
pub fn token_template_url() -> String {
    let groups: Vec<serde_json::Value> = PERMISSIONS.iter().map(|(key, kind, _)| serde_json::json!({ "key": key, "type": kind })).collect();
    let mut u = url::Url::parse("https://dash.cloudflare.com/").expect("a fixed url");
    u.query_pairs_mut().append_pair("to", "/:account/api-tokens").append_pair("name", "Alethio compute").append_pair("permissionGroupKeys", &serde_json::Value::Array(groups).to_string());
    u.to_string()
}

/// The dashboard page where the user deletes the token after disconnecting.
pub const TOKENS_PAGE: &str = "https://dash.cloudflare.com/?to=/:account/api-tokens";

/// A Cloudflare account id: 32 lowercase hex digits.
pub fn valid_account(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_template_link_asks_for_exactly_the_three_groups_on_the_dashboard() {
        let u = url::Url::parse(&token_template_url()).unwrap();
        assert_eq!((u.scheme(), u.host_str()), ("https", Some("dash.cloudflare.com")));
        let q: std::collections::HashMap<_, _> = u.query_pairs().into_owned().collect();
        assert_eq!(q["to"], "/:account/api-tokens");
        let groups: Vec<serde_json::Value> = serde_json::from_str(&q["permissionGroupKeys"]).unwrap();
        let keys: Vec<(&str, &str)> = groups.iter().map(|g| (g["key"].as_str().unwrap(), g["type"].as_str().unwrap())).collect();
        assert_eq!(keys, vec![("e086da7e2179491d91ee5f35b3ca210a", "edit"), ("bdbcd690c763475a985e8641dddc09f7", "edit"), ("c1fde68c7bcc44588cbb6ddbc16d6480", "read")]);
    }

    #[test]
    fn account_ids_are_32_lowercase_hex() {
        assert!(valid_account("0c143065ad1e9a14d10e122ac062f617"));
        for bad in ["", "0C143065AD1E9A14D10E122AC062F617", "0c143065ad1e9a14d10e122ac062f61", "0c143065ad1e9a14d10e122ac062f61z", "../../etc/passwd/aaaaaaaaaaaaaaaa"] {
            assert!(!valid_account(bad), "{bad}");
        }
    }
}
