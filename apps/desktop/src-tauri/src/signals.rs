//! SIGTERM and SIGINT quit the app the way the Quit menu does. The handler only records the
//! signal; a thread acts on it, so no work runs in signal context.

use std::sync::atomic::{AtomicI32, Ordering};
use std::time::Duration;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Sig {
    Quit,
    /// Debug builds only (SIGUSR2; WebKit's JavaScriptCore owns SIGUSR1): run "Pair a phone"
    /// with no UI, for the dev smoke.
    DevPair,
}

static PENDING: AtomicI32 = AtomicI32::new(0);

#[cfg(unix)]
extern "C" fn record(sig: nix::libc::c_int) {
    PENDING.store(sig, Ordering::SeqCst);
}

/// Installs the handlers and calls `on` from a dedicated thread for each signal received.
pub fn install(on: impl Fn(Sig) + Send + 'static) {
    #[cfg(unix)]
    {
        use nix::sys::signal::{SaFlags, SigAction, SigHandler, SigSet, Signal, sigaction};
        let act = SigAction::new(SigHandler::Handler(record), SaFlags::SA_RESTART, SigSet::empty());
        let mut sigs = vec![Signal::SIGTERM, Signal::SIGINT];
        if cfg!(debug_assertions) {
            sigs.push(Signal::SIGUSR2);
        }
        for s in sigs {
            // SAFETY: `record` only stores to an atomic, which is async-signal-safe.
            unsafe { sigaction(s, &act) }.expect("install a signal handler");
        }
    }
    std::thread::Builder::new()
        .name("signals".into())
        .spawn(move || {
            loop {
                std::thread::sleep(Duration::from_millis(100));
                match PENDING.swap(0, Ordering::SeqCst) {
                    0 => {}
                    #[cfg(unix)]
                    s if s == nix::libc::SIGUSR2 => on(Sig::DevPair),
                    _ => on(Sig::Quit),
                }
            }
        })
        .expect("spawn the signal thread");
}
