//! Settings' Cloudflare card (docs/CLOUDFLARE-COMPUTE.md): every action runs the node's own
//! `alethio-node cloudflare …` CLI, as the ChatGPT sign-in runs `logins …`, so the shell keeps no
//! Cloudflare token. A token typed in Settings goes to the CLI on stdin only. The window names a
//! link (`template` or `tokens`) and never supplies a URL.

use std::io::Write as _;
use std::path::PathBuf;
use std::process::{Command, Stdio};

use serde::Deserialize;
use serde_json::Value;

use super::App;
use crate::credential::Held;

/// The two pages the card opens, both on the Cloudflare dashboard.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CfLink {
    /// The prefilled account-token page (§2.2).
    Template,
    /// The account's token list, to delete the token after disconnecting.
    Tokens,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum CloudflareRequest {
    // Empty struct variants, so `deny_unknown_fields` refuses extra keys on them too.
    Status {},
    Connect { account: String, token: String },
    Disconnect {},
    OpenLink { link: CfLink },
    Limits { limits: serde_json::Value },
    /// Mints `machines` node codes on the control plane and runs setup with them.
    Setup { machines: u8, providers: Vec<String> },
    Machine { n: u8, on: bool },
    Teardown {},
}

/// A dashboard URL the shell may open: https on dash.cloudflare.com only.
pub fn dashboard_url_allowed(url: &str) -> bool {
    let Ok(u) = url::Url::parse(url) else { return false };
    u.scheme() == "https" && u.host_str() == Some("dash.cloudflare.com") && u.port().is_none() && u.username().is_empty() && u.password().is_none()
}

/// Where setup finds the relay bundle, the image and wrangler: the bundle's `cloudflare/`
/// directory, or for a dev build `ALETHIO_CF_WORKER_JS`, `ALETHIO_CF_IMAGE_DIR` and
/// `ALETHIO_CF_WRANGLER`.
fn sources(resources: &std::path::Path) -> Option<(PathBuf, PathBuf, PathBuf)> {
    let env = |k: &str| std::env::var_os(k).map(PathBuf::from);
    let worker = env("ALETHIO_CF_WORKER_JS").unwrap_or_else(|| resources.join("cloudflare/worker.js"));
    let image = env("ALETHIO_CF_IMAGE_DIR").unwrap_or_else(|| resources.join("cloudflare/image"));
    let wrangler = env("ALETHIO_CF_WRANGLER").unwrap_or_else(|| PathBuf::from("wrangler"));
    (worker.is_file() && image.join("Dockerfile").is_file()).then_some((worker, image, wrangler))
}

/// Removes the node of each machine in `status` (read before the teardown, which forgets them),
/// whether or not the teardown worked: a machine the user removed keeps no token. The ones
/// `remove` could not remove are named in the answer.
fn remove_machines(status: &Value, torn_down: Result<Value, String>, remove: impl Fn(&str) -> Result<(), String>) -> Result<Value, String> {
    let left: Vec<&str> = status["machines"].as_array().into_iter().flatten().filter(|m| m["node"].as_str().is_some_and(|node| remove(node).is_err())).filter_map(|m| m["name"].as_str()).collect();
    match torn_down {
        Ok(mut v) => {
            v["not_removed"] = left.into();
            Ok(v)
        }
        Err(e) if left.is_empty() => Err(e),
        Err(e) => Err(format!("{e}\nCould not remove {} from your machines; remove it in Machines.", left.join(", "))),
    }
}

impl App {
    fn cf(&self, args: &[&str], stdin: Option<&str>, tools: bool) -> Result<serde_json::Value, String> {
        let mut c = Command::new(&self.paths.alethio_node);
        c.arg("cloudflare").args(args).arg("--data").arg(&self.dirs.node).env_clear().envs(crate::stack::node_env(&self.host, &self.dirs, &self.paths));
        if tools {
            // wrangler and Docker live on the user's own PATH; wrangler's HOME is set by the node.
            for k in ["PATH", "DOCKER_HOST", "DOCKER_CONTEXT", "HOME"] {
                if let Some(v) = std::env::var_os(k) {
                    c.env(k, v);
                }
            }
        }
        c.stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = c.spawn().map_err(|e| format!("could not start the node: {e}"))?;
        if let Some(s) = stdin {
            child.stdin.take().expect("piped").write_all(s.as_bytes()).map_err(|e| e.to_string())?;
        }
        let out = child.wait_with_output().map_err(|e| e.to_string())?;
        let line = String::from_utf8_lossy(&out.stdout).lines().rfind(|l| l.starts_with('{')).map(String::from);
        match (out.status.success(), line) {
            (true, Some(l)) => serde_json::from_str(&l).map_err(|e| e.to_string()),
            _ => Err(String::from_utf8_lossy(&out.stderr).lines().last().unwrap_or("the node gave no answer").trim_start_matches("alethio-node: ").chars().take(400).collect()),
        }
    }

    /// Removes one of this control plane's machines, with this computer's credential.
    fn remove_node(&self, node: &str) -> Result<(), String> {
        let Held::Desktop(credential) = self.held() else { return Err("Full control is needed on this computer to remove a machine.".into()) };
        crate::cp::remove_node(&self.http, &self.target(), &credential, node)
    }

    /// One node pairing code from the control plane, minted with this computer's credential.
    fn node_code(&self) -> Result<String, String> {
        let Held::Desktop(credential) = self.held() else { return Err("Full control is needed on this computer to add a machine.".into()) };
        let r = self.http.post(self.target().url("/api/pair/codes")).header("cookie", crate::cp::cookie(&credential)).header("content-type", "application/json").body(r#"{"kind":"node"}"#).send().map_err(|e| e.to_string())?;
        if !r.status().is_success() {
            return Err(format!("the control plane refused a machine code ({})", r.status()));
        }
        let v: serde_json::Value = r.json().map_err(|e| e.to_string())?;
        v["code"].as_str().map(String::from).ok_or_else(|| "no code in the answer".into())
    }

    pub fn cloudflare(&self, req: CloudflareRequest) -> Result<serde_json::Value, String> {
        match req {
            CloudflareRequest::Status {} => {
                let mut v = self.cf(&["status"], None, false)?;
                v["setup_available"] = sources(&self.opts.resources).is_some().into();
                // The window names links; the addresses stay with the shell.
                if let Some(o) = v.as_object_mut() {
                    o.remove("template_url");
                    o.remove("tokens_page");
                }
                Ok(v)
            }
            CloudflareRequest::Connect { account, token } => {
                if !(account.len() == 32 && account.bytes().all(|b| b.is_ascii_hexdigit())) {
                    return Ok(serde_json::json!({ "refused": { "why": "bad_account_id" } }));
                }
                self.cf(&["connect", "--account", &account.to_ascii_lowercase(), "--token-stdin"], Some(token.trim()), false)
            }
            CloudflareRequest::Disconnect {} => self.cf(&["disconnect"], None, false),
            CloudflareRequest::OpenLink { link } => {
                let st = self.cf(&["status"], None, false)?;
                let url = match link {
                    CfLink::Template => st["template_url"].as_str(),
                    CfLink::Tokens => st["tokens_page"].as_str(),
                }
                .unwrap_or_default()
                .to_string();
                if !dashboard_url_allowed(&url) {
                    return Err("refused: that address is not on the Cloudflare dashboard".into());
                }
                crate::logins::open_external(&url).map_err(|e| format!("could not open the browser: {e}"))?;
                Ok(serde_json::json!({ "ok": true }))
            }
            CloudflareRequest::Limits { limits } => self.cf(&["limits", "--set", &limits.to_string()], None, false),
            CloudflareRequest::Setup { machines, providers } => {
                let (worker, image, wrangler) = sources(&self.opts.resources).ok_or("This build has no Cloudflare machine image.")?;
                if !(1..=4).contains(&machines) {
                    return Err("Set up 1 to 4 machines.".into());
                }
                let codes = (0..machines).map(|_| self.node_code()).collect::<Result<Vec<_>, _>>()?;
                let input = serde_json::json!({ "codes": codes, "providers": providers }).to_string();
                let (w, i, wr) = (worker.display().to_string(), image.display().to_string(), wrangler.display().to_string());
                self.cf(&["setup", "--worker-js", &w, "--image-dir", &i, "--wrangler", &wr, "--input-stdin"], Some(&input), true)
            }
            CloudflareRequest::Machine { n, on } => self.cf(&["machine", if on { "on" } else { "off" }, &n.to_string()], None, false),
            CloudflareRequest::Teardown {} => {
                let status = self.cf(&["status"], None, false)?;
                let wrangler = sources(&self.opts.resources).map(|s| s.2).unwrap_or_else(|| PathBuf::from("wrangler"));
                let torn_down = self.cf(&["teardown", "--wrangler", &wrangler.display().to_string()], None, true);
                remove_machines(&status, torn_down, |node| self.remove_node(node))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_cloudflare_dashboard_is_opened() {
        assert!(dashboard_url_allowed("https://dash.cloudflare.com/?to=/:account/api-tokens&name=Fixture%20compute"));
        for bad in ["http://dash.cloudflare.com/", "https://dash.cloudflare.com.evil.example/", "https://evil.example/https://dash.cloudflare.com/", "https://dash.cloudflare.com:8443/", "https://u@dash.cloudflare.com/", "https://cloudflare.com/", "javascript:alert(1)", ""] {
            assert!(!dashboard_url_allowed(bad), "{bad}");
        }
    }

    fn two_machines() -> Value {
        serde_json::json!({ "machines": [{ "n": 1, "node": "node:A", "name": "Cloudflare 1" }, { "n": 2, "node": "node:B", "name": "Cloudflare 2" }] })
    }

    #[test]
    fn a_teardown_removes_every_machine_even_when_the_cli_failed_and_names_the_ones_left() {
        for cli in [Ok(serde_json::json!({ "removed": [] })), Err("wrangler delete failed".to_string())] {
            let asked = std::cell::RefCell::new(Vec::new());
            let all = remove_machines(&two_machines(), cli.clone(), |node| {
                asked.borrow_mut().push(node.to_string());
                Ok(())
            });
            assert_eq!(*asked.borrow(), ["node:A", "node:B"], "{cli:?}");
            assert_eq!(all, cli.clone().map(|_| serde_json::json!({ "removed": [], "not_removed": [] })));

            let one = remove_machines(&two_machines(), cli.clone(), |node| if node == "node:A" { Err("refused".into()) } else { Ok(()) });
            match cli {
                Ok(_) => assert_eq!(one.unwrap()["not_removed"], serde_json::json!(["Cloudflare 1"])),
                Err(e) => assert_eq!(one.unwrap_err(), format!("{e}\nCould not remove Cloudflare 1 from your machines; remove it in Machines.")),
            }
        }
    }

    #[test]
    fn requests_are_tagged_by_action_and_refuse_unknown_fields() {
        let r: CloudflareRequest = serde_json::from_str(r#"{"action":"connect","account":"a","token":"t"}"#).unwrap();
        assert!(matches!(r, CloudflareRequest::Connect { .. }));
        assert!(serde_json::from_str::<CloudflareRequest>(r#"{"action":"open_link","link":"https://evil.example"}"#).is_err());
        assert!(serde_json::from_str::<CloudflareRequest>(r#"{"action":"status","url":"x"}"#).is_err());
        let r: CloudflareRequest = serde_json::from_str(r#"{"action":"setup","machines":1,"providers":["deepseek"]}"#).unwrap();
        assert!(matches!(r, CloudflareRequest::Setup { machines: 1, .. }));
    }
}
