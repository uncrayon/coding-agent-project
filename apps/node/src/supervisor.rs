//! Runs harness sessions (§5, from M0-3): one task per session drives an ACP client over the
//! harness's stdio, maps updates into the outbox, holds permission requests until a decision
//! job arrives, and cancels on request. Jobs reach a running session through its command
//! channel; a session that is not running answers every decision or cancel with `ok: false`.

use std::collections::HashMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Instant;

use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::schema::{
    CancelNotification, ContentBlock, InitializeRequest, NewSessionRequest, PromptRequest,
    RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse, SelectedPermissionOutcome, SessionId as AcpSessionId,
    TextContent,
};
use agent_client_protocol::{Agent, Client, Lines, UntypedMessage};
use alethio_protocol::*;
use futures::FutureExt;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};

use crate::launch::{HarnessPaths, launch};
use crate::mapping::{Inbound, Mapped, Mapper, fit, truncate};
use crate::outbox::{Draft, SessionRow, Store};
use crate::process::{self, LaunchSpec};
use crate::workspace::{self, Workspace};

/// How permission requests are answered. `AutoAllow` exists only in `run-once` builds.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Policy {
    AskUser,
    #[cfg(feature = "test-auto-allow")]
    AutoAllow,
}

pub struct Config {
    pub data_dir: PathBuf,
    pub work_root: PathBuf,
    pub paths: HarnessPaths,
    pub policy: Policy,
}

enum Command {
    Decide(ApprovalDecision, oneshot::Sender<JobResult>),
    Cancel(oneshot::Sender<JobResult>),
}

enum FromAgent {
    Msg(Inbound),
    Permission { raw: Value, reply: oneshot::Sender<RequestPermissionOutcome> },
}

/// What a finished turn reports to `run-once`.
#[derive(Clone, Debug, Default)]
pub struct TurnReport {
    pub state: String,
    pub stop_reason: Option<String>,
    pub mode: Option<String>,
    pub worktree: PathBuf,
}

pub struct Supervisor {
    store: Arc<Store>,
    cfg: Config,
    live: Mutex<HashMap<SessionId, mpsc::UnboundedSender<Command>>>,
}

fn ulid_of(session: &SessionId) -> &str {
    &session.as_str()["session:".len()..]
}

impl Supervisor {
    pub fn new(store: Arc<Store>, cfg: Config) -> Arc<Self> {
        Arc::new(Self { store, cfg, live: Mutex::new(HashMap::new()) })
    }

    pub fn store(&self) -> &Arc<Store> {
        &self.store
    }

    fn live(&self) -> MutexGuard<'_, HashMap<SessionId, mpsc::UnboundedSender<Command>>> {
        self.live.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn workspace(&self) -> Workspace {
        Workspace::new(&self.cfg.work_root, self.store.node().clone())
    }

    /// Runs one job from the control plane. Start is accepted at once and runs in the
    /// background; a decision or cancel is answered by the running session.
    pub async fn handle_job(self: &Arc<Self>, session: SessionId, job: Job) -> JobResult {
        match job {
            Job::StartSession { prompt, harness, model, repo } => match self.start(session, prompt, harness, model, repo) {
                Ok(_) => JobResult::Ok,
                Err(reason) => JobResult::Failed { reason },
            },
            Job::ApprovalDecision { decision } => self.command(&session, |tx| Command::Decide(decision, tx)).await,
            Job::Cancel => self.command(&session, Command::Cancel).await,
        }
    }

    async fn command(&self, session: &SessionId, make: impl FnOnce(oneshot::Sender<JobResult>) -> Command) -> JobResult {
        let Some(tx) = self.live().get(session).cloned() else {
            return JobResult::Failed { reason: "session is not running on this node".into() };
        };
        let (reply, rx) = oneshot::channel();
        if tx.send(make(reply)).is_err() {
            return JobResult::Failed { reason: "session is not running on this node".into() };
        }
        rx.await.unwrap_or(JobResult::Failed { reason: "session ended".into() })
    }

    /// Starts a session task. A start for a session this node already knows is a no-op, so a
    /// redelivered job never runs the harness twice.
    pub fn start(
        self: &Arc<Self>,
        session: SessionId,
        prompt: String,
        harness: HarnessId,
        model: String,
        repo: RepoRef,
    ) -> Result<Option<tokio::task::JoinHandle<TurnReport>>, String> {
        if self.store.session(&session).map_err(|e| e.to_string())?.is_some() {
            return Ok(None);
        }
        let ws = self.workspace();
        let row = SessionRow {
            session: session.to_string(),
            worktree: ws.worktree_path(ulid_of(&session)).display().to_string(),
            branch: workspace::branch_name(ulid_of(&session)),
            harness: harness.to_string(),
            model: model.clone(),
            state: "starting".into(),
            ..Default::default()
        };
        self.store.put_session(&row).map_err(|e| e.to_string())?;
        let (tx, rx) = mpsc::unbounded_channel();
        self.live().insert(session.clone(), tx);
        let me = self.clone();
        let turn = tokio::spawn({
            let (me, session) = (me.clone(), session.clone());
            async move { me.run(session, prompt, harness, model, repo, rx).await }
        });
        Ok(Some(tokio::spawn(async move {
            let report = match turn.await {
                Ok(report) => report,
                Err(e) => me.after_panic(&session, e),
            };
            me.live().remove(&session);
            report
        })))
    }

    /// The session task died without ending its turn: run the end-of-turn teardown, then log
    /// the panic and the terminal `status failed`.
    fn after_panic(&self, session: &SessionId, e: tokio::task::JoinError) -> TurnReport {
        let message = match e.try_into_panic() {
            Ok(p) => p.downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| p.downcast_ref::<String>().cloned()).unwrap_or_else(|| "non-string panic".into()),
            Err(e) => e.to_string(),
        };
        self.stop_harness(session);
        let worktree = self.workspace().worktree_path(ulid_of(session));
        self.log_one(session, self.node_actor(), EventBody::Error(ErrorPayload { location: "supervisor".into(), message: format!("session task panicked: {message}"), raw: None }));
        self.finish_failed(session, TurnReport { worktree, ..Default::default() }, "session task panicked")
    }

    /// End-of-turn step 1 (§1.8): the harness group recorded for this session is killed and
    /// forgotten. Idempotent, so the normal and the panic path both run it.
    fn stop_harness(&self, session: &SessionId) {
        if let Ok(Some(row)) = self.store.session(session)
            && let (Some(pgid), Some(start)) = (row.adapter_pgid, row.adapter_start_time.as_deref())
        {
            process::reap_orphan(pgid as i32, start);
        }
        let _ = self.store.set_adapter(session, None, None);
    }

    fn node_actor(&self) -> Actor {
        Actor::Node { node: self.store.node().clone() }
    }

    fn log(&self, session: &SessionId, drafts: Vec<Draft>) {
        if let Err(e) = self.store.append(session, drafts) {
            eprintln!("supervisor: outbox append failed for {session}: {e}");
        }
    }

    fn log_one(&self, session: &SessionId, actor: Actor, body: EventBody) -> EventId {
        let eid = self.store.mint_eid();
        self.log(session, vec![Draft { eid: eid.clone(), actor, causation_id: None, body: fit(body) }]);
        eid
    }

    async fn run(
        self: &Arc<Self>,
        session: SessionId,
        prompt: String,
        harness: HarnessId,
        model: String,
        repo: RepoRef,
        mut commands: mpsc::UnboundedReceiver<Command>,
    ) -> TurnReport {
        let ulid = ulid_of(&session).to_string();
        let status = |state, detail: Option<String>| EventBody::Status(StatusChange { state, stop_reason: None, detail });
        self.log_one(&session, self.node_actor(), status(StatusState::Starting, None));

        let ws = self.workspace();
        let mut report = TurnReport { worktree: ws.worktree_path(&ulid), ..Default::default() };
        let base = match ws.prepare(&repo, &ulid) {
            Ok(base) => base,
            Err(e) => {
                self.log_one(&session, self.node_actor(), EventBody::Error(ErrorPayload { location: "workspace".into(), message: e.clone(), raw: None }));
                return self.finish_failed(&session, report, &format!("workspace: {e}"));
            }
        };
        let _ = self.store.set_last_checkpoint(&session, &base);
        let home = self.cfg.work_root.join("homes").join(&ulid);
        let wire_dir = self.cfg.data_dir.join("wire");
        let spec = std::fs::create_dir_all(&home)
            .and_then(|_| std::fs::create_dir_all(&wire_dir))
            .map_err(|e| e.to_string())
            .and_then(|_| launch(&harness, &model, &self.cfg.paths, &home, &report.worktree, |k| std::env::var(k).ok()));
        let spec = match spec {
            Ok(s) => s,
            Err(e) => return self.finish_failed(&session, report, &format!("launch: {e}")),
        };
        let result = self.drive(&session, &harness, &prompt, spec, &wire_dir.join(format!("{ulid}.jsonl")), &mut commands).await;
        self.stop_harness(&session);
        commands.close();
        while let Ok(cmd) = commands.try_recv() {
            let (Command::Decide(_, r) | Command::Cancel(r)) = cmd;
            let _ = r.send(JobResult::Failed { reason: "session ended".into() });
        }
        match result {
            Ok((stop, mode)) => {
                report.mode = mode;
                let state = if stop == "cancelled" { StatusState::Cancelled } else { StatusState::Done };
                self.finish_turn(&session, &harness, &model, &repo, state, Some(stop), report)
            }
            Err(e) => {
                self.log_one(&session, self.node_actor(), EventBody::Error(ErrorPayload { location: "acp".into(), message: e.clone(), raw: None }));
                self.finish_failed(&session, report, &e)
            }
        }
    }

    fn finish_failed(&self, session: &SessionId, mut report: TurnReport, detail: &str) -> TurnReport {
        let body = EventBody::Status(StatusChange { state: StatusState::Failed, stop_reason: None, detail: Some(detail.into()) });
        self.log_one(session, self.node_actor(), body);
        let _ = self.store.set_session_state(session, "failed");
        report.state = "failed".into();
        report
    }

    /// The end of a turn (§1.8): a checkpoint commit and `workspace` event when the tree is
    /// dirty, then the terminal `status`, whose `eid` the commit names as `Causation-Id`.
    #[allow(clippy::too_many_arguments)]
    fn finish_turn(
        &self,
        session: &SessionId,
        harness: &HarnessId,
        model: &str,
        repo: &RepoRef,
        state: StatusState,
        stop_reason: Option<String>,
        mut report: TurnReport,
    ) -> TurnReport {
        let served = self.served_model(session);
        let trailer_model = served.unwrap_or_else(|| format!("unreported:{model}"));
        let end = workspace::TurnEnd { session: session.clone(), harness: harness.clone(), model: trailer_model, repo: repo.clone(), state, stop_reason };
        if let Err(e) = self.workspace().end_turn(&self.store, end) {
            eprintln!("supervisor: end of turn for {session} failed: {e}");
            return self.finish_failed(session, report, &format!("end of turn: {e}"));
        }
        report.state = serde_json::to_value(state).unwrap().as_str().unwrap().into();
        report.stop_reason = self.store.events(session).ok().and_then(|evs| {
            evs.iter().rev().find_map(|e| if let EventBody::Status(s) = &e.body { Some(s.stop_reason.clone()) } else { None })?
        });
        report
    }

    fn served_model(&self, session: &SessionId) -> Option<String> {
        let events = self.store.events(session).ok()?;
        events.iter().rev().find_map(|e| if let EventBody::Usage(u) = &e.body { u.served_model.clone() } else { None })
    }

    /// Spawns the harness and runs one prompt turn over ACP. Returns the ACP stop reason
    /// (snake case, as on the wire) and the `mode` the harness reports after it was set.
    async fn drive(
        self: &Arc<Self>,
        session: &SessionId,
        harness: &HarnessId,
        prompt: &str,
        spec: LaunchSpec,
        wire_path: &Path,
        commands: &mut mpsc::UnboundedReceiver<Command>,
    ) -> Result<(String, Option<String>), String> {
        let stderr = std::fs::File::create(wire_path.with_extension("stderr")).map_err(|e| e.to_string())?;
        let mut spawned = process::spawn(&spec, Stdio::from(stderr)).map_err(|e| format!("spawn {}: {e}", spec.program.display()))?;
        let pgid = spawned.pgid;
        let _ = self.store.set_adapter(session, Some(pgid as i64), Some(&spawned.start_time));
        let stdin = spawned.child.stdin.take().expect("piped");
        let stdout = spawned.child.stdout.take().expect("piped");
        let outgoing = futures::sink::unfold(stdin, |mut w, line: String| async move {
            w.write_all(line.as_bytes()).await?;
            w.write_all(b"\n").await?;
            w.flush().await?;
            Ok::<_, std::io::Error>(w)
        });
        let incoming = futures::stream::unfold(BufReader::new(stdout).lines(), |mut lines| async move {
            match lines.next_line().await {
                Ok(Some(l)) => Some((Ok(l), lines)),
                Ok(None) => None,
                Err(e) => Some((Err(e), lines)),
            }
        });
        let wire = std::fs::OpenOptions::new().create(true).append(true).open(wire_path).map_err(|e| e.to_string())?;

        let (in_tx, in_rx) = mpsc::unbounded_channel::<FromAgent>();
        let perm_tx = in_tx.clone();
        let result = Client
            .v1()
            .on_receive_request(
                async move |req: RequestPermissionRequest, responder, cx| {
                    let (reply, rx) = oneshot::channel();
                    let raw = serde_json::to_value(&req).unwrap_or(Value::Null);
                    let _ = perm_tx.send(FromAgent::Permission { raw, reply });
                    cx.spawn(async move {
                        let outcome = rx.await.unwrap_or(RequestPermissionOutcome::Cancelled);
                        responder.respond(RequestPermissionResponse::new(outcome))
                    })
                },
                agent_client_protocol::on_receive_request!(),
            )
            .on_receive_request(
                async move |_req: UntypedMessage, responder, _cx| responder.respond_with_error(agent_client_protocol::Error::method_not_found()),
                agent_client_protocol::on_receive_request!(),
            )
            .on_receive_notification(
                async move |n: UntypedMessage, _cx| {
                    let msg = if n.method == "session/update" {
                        Inbound::Update(n.params["update"].clone())
                    } else {
                        Inbound::Notification { method: n.method.clone(), params: n.params.clone() }
                    };
                    let _ = in_tx.send(FromAgent::Msg(msg));
                    Ok(())
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .connect_with(Lines::new(outgoing, incoming), {
                let me = self.clone();
                let session = session.clone();
                let harness = harness.clone();
                let cwd = spec.cwd.clone();
                let prompt = prompt.to_string();
                async move |cx| {
                    let turn = Turn { sup: me, session, harness, wire, mapper: Mapper::default(), pending: HashMap::new(), cancelled: false };
                    turn.run(cx, &cwd, &prompt, in_rx, commands).await
                }
            })
            .await
            .map_err(|e| e.to_string());
        process::kill_group(pgid);
        let _ = spawned.child.wait().await;
        result
    }
}

struct Turn {
    sup: Arc<Supervisor>,
    session: SessionId,
    harness: HarnessId,
    wire: std::fs::File,
    mapper: Mapper,
    pending: HashMap<RequestId, (oneshot::Sender<RequestPermissionOutcome>, Vec<PermissionOption>)>,
    cancelled: bool,
}

impl Turn {
    fn agent(&self) -> Actor {
        Actor::Agent { harness: self.harness.clone() }
    }

    /// Logs mapped events in one append and writes each inbound message to the wire log
    /// with the `eid` it became.
    fn log_mapped(&mut self, mapped: Vec<Mapped>) {
        if mapped.is_empty() {
            return;
        }
        let mut drafts = Vec::new();
        let mut lines = String::new();
        let ts = crate::outbox::now_rfc3339();
        for m in mapped {
            let eid = self.sup.store.mint_eid();
            for i in &m.inbound {
                lines.push_str(&json!({"ts": ts, "method": i.method(), "eid": eid, "update": i.raw()}).to_string());
                lines.push('\n');
            }
            drafts.push(Draft { eid, actor: self.agent(), causation_id: None, body: fit(m.body) });
        }
        self.sup.log(&self.session, drafts);
        let _ = self.wire.write_all(lines.as_bytes());
    }

    fn on_agent(&mut self, msg: FromAgent) {
        match msg {
            FromAgent::Msg(m) => {
                let out = self.mapper.push(m, Instant::now());
                self.log_mapped(out);
            }
            FromAgent::Permission { raw, reply } => {
                let flushed: Vec<Mapped> = self.mapper.flush().into_iter().collect();
                self.log_mapped(flushed);
                if self.cancelled {
                    let _ = reply.send(RequestPermissionOutcome::Cancelled);
                    return;
                }
                let request_id = RequestId::parse(format!("apr_{}", ulid::Ulid::generate())).expect("valid");
                let options: Vec<PermissionOption> = raw["options"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|o| {
                        Some(PermissionOption {
                            option_id: o["optionId"].as_str()?.into(),
                            kind: serde_json::from_value(o["kind"].clone()).ok()?,
                            name: o["name"].as_str().unwrap_or_default().into(),
                        })
                    })
                    .collect();
                let tool_call_id = ToolCallId::parse(raw["toolCall"]["toolCallId"].as_str().unwrap_or("unknown")).expect("non-empty");
                let eid = self.sup.store.mint_eid();
                let line = json!({"ts": crate::outbox::now_rfc3339(), "method": "session/request_permission", "eid": eid, "update": raw});
                let body = EventBody::ApprovalRequest(ApprovalRequest { request_id: request_id.clone(), tool_call_id, options: options.clone(), raw: truncate(raw) });
                self.sup.log(&self.session, vec![Draft { eid, actor: self.agent(), causation_id: None, body: fit(body) }]);
                let _ = writeln!(self.wire, "{line}");
                self.pending.insert(request_id.clone(), (reply, options));
                if self.sup.cfg.policy != Policy::AskUser {
                    self.auto_allow(&request_id);
                }
            }
        }
    }

    #[allow(unused_variables)]
    fn auto_allow(&mut self, request_id: &RequestId) {
        #[cfg(feature = "test-auto-allow")]
        if let Some((reply, options)) = self.pending.remove(request_id) {
            let pick = [PermissionKind::AllowOnce, PermissionKind::AllowAlways].iter().find_map(|k| options.iter().find(|o| o.kind == *k));
            let outcome = match pick {
                Some(o) => RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(o.option_id.clone())),
                None => RequestPermissionOutcome::Cancelled,
            };
            let _ = reply.send(outcome);
        }
    }

    fn decide(&mut self, d: ApprovalDecision) -> JobResult {
        #[cfg(feature = "test-auto-allow")]
        if self.harness.as_str() == "test-panic" {
            panic!("test-panic harness got a decision");
        }
        let Some((reply, options)) = self.pending.remove(&d.request_id) else {
            return JobResult::Failed { reason: "no pending request with that id".into() };
        };
        if !options.iter().any(|o| o.option_id == d.option_id) {
            self.pending.insert(d.request_id, (reply, options));
            return JobResult::Failed { reason: "option was not offered".into() };
        }
        let _ = reply.send(RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(d.option_id)));
        JobResult::Ok
    }

    fn cancel_pending(&mut self) {
        for (_, (reply, _)) in self.pending.drain() {
            let _ = reply.send(RequestPermissionOutcome::Cancelled);
        }
    }

    async fn run(
        mut self,
        cx: agent_client_protocol::v1::ConnectionTo<Agent>,
        cwd: &Path,
        prompt: &str,
        mut inbound: mpsc::UnboundedReceiver<FromAgent>,
        commands: &mut mpsc::UnboundedReceiver<Command>,
    ) -> Result<(String, Option<String>), agent_client_protocol::Error> {
        cx.send_request(InitializeRequest::new(ProtocolVersion::V1)).block_task().await?;
        let ns = cx.send_request(NewSessionRequest::new(cwd.to_path_buf())).block_task().await?;
        let sid: AcpSessionId = ns.session_id.clone();
        let _ = self.sup.store.set_acp_session(&self.session, &sid.0);
        let ns_v = serde_json::to_value(&ns).unwrap_or(Value::Null);
        let offers_mode = ns_v["configOptions"].as_array().is_some_and(|a| a.iter().any(|o| o["id"] == "mode"));
        let mut mode = None;
        if offers_mode {
            let req = UntypedMessage::new("session/set_config_option", json!({"sessionId": sid.0, "configId": "mode", "value": "default"}))?;
            let r = cx.send_request(req).block_task().await?;
            mode = r["configOptions"].as_array().into_iter().flatten().find(|o| o["id"] == "mode").and_then(|o| o["currentValue"].as_str().map(str::to_string));
        }
        let _ = self.sup.store.set_session_state(&self.session, "running");
        let running = EventBody::Status(StatusChange { state: StatusState::Running, stop_reason: None, detail: None });
        self.sup.log_one(&self.session, self.sup.node_actor(), running);

        let blocks = vec![ContentBlock::Text(TextContent::new(prompt.to_string()))];
        let mut turn = cx.send_request(PromptRequest::new(sid.clone(), blocks)).block_task().boxed();
        let response = loop {
            let deadline = self.mapper.deadline();
            tokio::select! {
                r = &mut turn => break r?,
                Some(msg) = inbound.recv() => self.on_agent(msg),
                Some(cmd) = commands.recv() => match cmd {
                    Command::Decide(d, reply) => { let _ = reply.send(self.decide(d)); }
                    Command::Cancel(reply) => {
                        self.cancelled = true;
                        cx.send_notification(CancelNotification::new(sid.clone()))?;
                        self.cancel_pending();
                        let _ = reply.send(JobResult::Ok);
                    }
                },
                _ = async { tokio::time::sleep_until(deadline.unwrap().into()).await }, if deadline.is_some() => {
                    let flushed: Vec<Mapped> = self.mapper.flush().into_iter().collect();
                    self.log_mapped(flushed);
                }
            }
        };
        while let Ok(msg) = inbound.try_recv() {
            self.on_agent(msg);
        }
        let flushed: Vec<Mapped> = self.mapper.flush().into_iter().collect();
        self.log_mapped(flushed);
        self.cancel_pending();
        let stop = serde_json::to_value(response.stop_reason).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_else(|| "unknown".into());
        Ok((stop, mode))
    }
}

/// On node start: kill harness groups that outlived a previous node process, and end every
/// session that was mid-turn (resuming a turn is not in M1).
pub fn recover(store: &Store, work_root: &Path) -> Result<(), String> {
    let ws = Workspace::new(work_root, store.node().clone());
    for row in store.sessions_in_states(&["starting", "running"]).map_err(|e| e.to_string())? {
        if let (Some(pgid), Some(start)) = (row.adapter_pgid, row.adapter_start_time.as_deref()) {
            process::reap_orphan(pgid as i32, start);
        }
        let session = SessionId::parse(row.session.clone())?;
        let _ = store.set_adapter(&session, None, None);
        let pending = store.pending_checkpoints().map_err(|e| e.to_string())?;
        if pending.iter().any(|p| p.session == session) {
            continue;
        }
        let body = EventBody::Status(StatusChange { state: StatusState::Failed, stop_reason: None, detail: Some("node restarted mid-turn".into()) });
        store
            .append_with(&session, vec![Draft { eid: store.mint_eid(), actor: Actor::Node { node: store.node().clone() }, causation_id: None, body }], |tx| {
                tx.execute("UPDATE sessions SET state = 'failed' WHERE session = ?", [session.as_str()]).map(|_| ())
            })
            .map_err(|e| e.to_string())?;
    }
    ws.recover_checkpoints(store)
}
