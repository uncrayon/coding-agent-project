//! Recording stubs for the M5.2 seams one lane's tests drive before the other lane's code is
//! green (M5.2 plan §5): the broker's `SignInAdmission` (L's) and the plan route's `TurnSink` (S's).

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use alethio_node::gateway::TurnSink;
use alethio_node::logins::{AdmitGuard, SignInAdmission};
use alethio_protocol::{LoginFailure, LoginRefusal, SessionId};
use futures::future::BoxFuture;
use tokio::sync::watch;

/// Admits on its own gate, or answers `refuse` while it is set. `cancelled()` resolves once the
/// test calls `cancel`.
pub struct RecordingAdmission {
    pub gate: Arc<tokio::sync::Mutex<()>>,
    pub refuse: Mutex<Option<LoginRefusal>>,
    admits: AtomicU32,
    cancel: watch::Sender<Option<LoginRefusal>>,
}

impl RecordingAdmission {
    pub fn new() -> Arc<Self> {
        Arc::new(Self { gate: Arc::default(), refuse: Mutex::default(), admits: AtomicU32::new(0), cancel: watch::channel(None).0 })
    }

    pub fn cancel(&self, why: LoginRefusal) {
        self.cancel.send_replace(Some(why));
    }

    pub fn admits(&self) -> u32 {
        self.admits.load(Ordering::SeqCst)
    }
}

impl SignInAdmission for RecordingAdmission {
    fn admit(&self) -> BoxFuture<'_, Result<AdmitGuard, LoginRefusal>> {
        Box::pin(async move {
            let held = self.gate.clone().lock_owned().await;
            self.admits.fetch_add(1, Ordering::SeqCst);
            match *self.refuse.lock().unwrap() {
                Some(why) => Err(why),
                None => Ok(AdmitGuard(held)),
            }
        })
    }

    fn cancelled(&self) -> BoxFuture<'static, LoginRefusal> {
        let mut rx = self.cancel.subscribe();
        Box::pin(async move {
            let why = rx.wait_for(Option::is_some).await.map(|v| *v);
            match why {
                Ok(Some(why)) => why,
                _ => futures::future::pending().await,
            }
        })
    }
}

/// `Logins::any_on` as the test sets it, behind a gate of its own (U0-S's `Logins` is a stub
/// until L1a). Counts the decisions it answered.
#[derive(Default)]
pub struct LoginsOn {
    pub on: std::sync::atomic::AtomicBool,
    pub gate: tokio::sync::Mutex<()>,
    pub decisions: AtomicU32,
}

impl LoginsOn {
    pub fn new(on: bool) -> Arc<Self> {
        Arc::new(Self { on: on.into(), ..Self::default() })
    }
}

impl alethio_node::process::sandbox::LaunchGate for LoginsOn {
    fn decide<'a>(&'a self, register: Box<dyn FnOnce(bool) + Send + 'a>) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            let _gate = self.gate.lock().await;
            let on = self.on.load(Ordering::SeqCst);
            self.decisions.fetch_add(1, Ordering::SeqCst);
            register(on);
            on
        })
    }
}

/// Records every `fail_turn` in order.
#[derive(Default)]
pub struct RecordingTurns {
    pub failed: Mutex<Vec<(SessionId, LoginFailure)>>,
}

impl TurnSink for RecordingTurns {
    fn fail_turn(&self, session: &SessionId, why: LoginFailure) -> BoxFuture<'_, ()> {
        self.failed.lock().unwrap().push((session.clone(), why));
        Box::pin(async {})
    }
}
