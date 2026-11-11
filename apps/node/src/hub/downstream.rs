//! One downstream MCP server: a stdio JSON-RPC child in its own process group, with an env
//! built from empty, an empty per-session working directory and no descriptor above 2.

use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin};
use tokio::sync::oneshot;

use crate::tokens::lock_recover;

#[derive(Debug, PartialEq)]
pub enum CallError {
    Timeout,
    Closed,
    Cancelled,
}

pub struct Downstream {
    pub pid: u32,
    stdin: tokio::sync::Mutex<ChildStdin>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>,
    next_id: AtomicU64,
    child: Mutex<Option<Child>>,
}

impl Downstream {
    pub async fn spawn(launch: &crate::process::LaunchSpec, log: &Path) -> Result<Arc<Self>, String> {
        use std::os::unix::process::CommandExt as _;
        std::fs::create_dir_all(&launch.cwd).map_err(|e| e.to_string())?;
        let stderr = std::fs::File::create(log).map_err(|e| e.to_string())?;
        let mut cmd = std::process::Command::new(&launch.program);
        cmd.args(&launch.args)
            .env_clear()
            .envs(launch.env.iter().map(|(k, v)| (k, v)))
            .current_dir(&launch.cwd)
            .process_group(0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        crate::process::sandbox::close_fds_above_2(&mut cmd, None);
        let mut child = tokio::process::Command::from(cmd).kill_on_drop(true).spawn().map_err(|e| format!("spawn {}: {e}", launch.program.display()))?;
        crate::process::copy_stderr(&mut child, stderr);
        let pid = child.id().ok_or("child exited at once")?;
        crate::process::track(pid as i32);
        let stdin = child.stdin.take().expect("piped");
        let stdout = child.stdout.take().expect("piped");
        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>> = Arc::default();
        let reader_pending = pending.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
                if let Some(id) = msg["id"].as_u64()
                    && (msg.get("result").is_some() || msg.get("error").is_some())
                {
                    if let Some(tx) = lock_recover(&reader_pending).remove(&id) {
                        let _ = tx.send(msg);
                    }
                } else if msg["method"] == "notifications/tools/list_changed" {
                    eprintln!("hub: downstream {pid} changed its tool list; ignored for this session");
                }
            }
            lock_recover(&reader_pending).clear();
        });
        Ok(Arc::new(Self { pid, stdin: tokio::sync::Mutex::new(stdin), pending, next_id: AtomicU64::new(1), child: Mutex::new(Some(child)) }))
    }

    async fn write(&self, msg: &Value) -> Result<(), CallError> {
        let mut line = serde_json::to_vec(msg).expect("json");
        line.push(b'\n');
        let mut stdin = self.stdin.lock().await;
        stdin.write_all(&line).await.map_err(|_| CallError::Closed)?;
        stdin.flush().await.map_err(|_| CallError::Closed)
    }

    /// Sends a request; returns the downstream id and a receiver for the whole response message.
    pub async fn send(&self, method: &str, params: Value) -> Result<(u64, oneshot::Receiver<Value>), CallError> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        lock_recover(&self.pending).insert(id, tx);
        self.write(&json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})).await?;
        Ok((id, rx))
    }

    pub async fn request(&self, method: &str, params: Value, within: Duration) -> Result<Value, CallError> {
        let (_, rx) = self.send(method, params).await?;
        match tokio::time::timeout(within, rx).await {
            Ok(Ok(v)) => Ok(v),
            Ok(Err(_)) => Err(CallError::Closed),
            Err(_) => Err(CallError::Timeout),
        }
    }

    /// Drops the waiter for a request that will not be answered (cancelled or timed out).
    pub fn forget(&self, id: u64) {
        lock_recover(&self.pending).remove(&id);
    }

    pub async fn notify(&self, method: &str, params: Value) {
        let _ = self.write(&json!({"jsonrpc": "2.0", "method": method, "params": params})).await;
    }

    /// `initialize`, `notifications/initialized`, then every page of `tools/list`.
    pub async fn handshake(&self) -> Result<Vec<Value>, String> {
        let t = Duration::from_secs(30);
        let init = self
            .request("initialize", json!({"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "alethio-hub", "version": env!("CARGO_PKG_VERSION")}}), t)
            .await
            .map_err(|e| format!("initialize: {e:?}"))?;
        if init.get("error").is_some() {
            return Err(format!("initialize: {}", init["error"]));
        }
        self.notify("notifications/initialized", json!({})).await;
        let mut tools = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let params = cursor.as_ref().map(|c| json!({"cursor": c})).unwrap_or(json!({}));
            let r = self.request("tools/list", params, t).await.map_err(|e| format!("tools/list: {e:?}"))?;
            tools.extend(r["result"]["tools"].as_array().cloned().unwrap_or_default());
            match r["result"]["nextCursor"].as_str() {
                Some(c) if !c.is_empty() => cursor = Some(c.into()),
                _ => break,
            }
        }
        Ok(tools)
    }

    /// Kills the whole process group.
    pub fn kill(&self) {
        crate::process::kill_group(self.pid as i32);
        if let Some(mut c) = lock_recover(&self.child).take() {
            let _ = c.start_kill();
        }
    }
}

impl Drop for Downstream {
    fn drop(&mut self) {
        self.kill();
    }
}
