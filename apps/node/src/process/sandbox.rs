//! The sandbox (M5.2 §1.9). In this U0-S stub the self-test that `Logins::check` reruns always
//! fails, because no profile exists yet. S1a and S1b build it.

use std::path::Path;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SandboxHealth {
    Ok,
    Failed(String),
}

/// `alethio-node guard --self-test` under the real profile: one probe per denied class, each
/// of which must be refused, with the canaries planted in `data_dir` and a scratch session home
/// under `work_root`.
pub async fn self_test(data_dir: &Path, work_root: &Path) -> SandboxHealth {
    let _ = (data_dir, work_root);
    SandboxHealth::Failed("sandbox not built".into())
}
