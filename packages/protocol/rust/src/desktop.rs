//! M5 desktop shapes (docs/M5-PLAN.md §1.5, §1.6): what the shell shares with its setup page
//! and what it reads from the node's STATUS lines. The shell parses them with serde.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{DeviceId, HarnessId, HarnessInfo, LoginProvider, LoginState, NodeId, ProviderId};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SidecarName {
    Workerd,
    Node,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum LinkState {
    Connecting,
    Connected,
    Closed,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "t", rename_all = "snake_case")]
#[ts(export)]
pub enum SidecarState {
    Starting,
    Healthy,
    Backoff { attempt: u32, retry_at: String },
    Stopping,
    Stopped,
    Failed { reason: String },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ExitInfo {
    pub code: Option<i32>,
    pub signal: Option<i32>,
    pub at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SidecarView {
    pub name: SidecarName,
    pub state: SidecarState,
    pub pid: Option<u32>,
    pub restarts: u32,
    pub last_exit: Option<ExitInfo>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct NodeLinkView {
    pub state: LinkState,
    pub node: Option<NodeId>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "t", rename_all = "snake_case")]
#[ts(export)]
pub enum SdkState {
    Fetching,
    Ready,
    Failed { reason: String },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "t", rename_all = "snake_case")]
#[ts(export)]
pub enum ClaudeCli {
    Found { path: String, version: String, sdk: SdkState },
    Unsupported { path: String, version: String, floor: String, ceiling: String },
    Missing { searched: Vec<String>, install: String },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "t", rename_all = "snake_case")]
#[ts(export)]
pub enum PhonePairing {
    NotStarted,
    Pairing { code: String, url: String, qr_svg: String, expires_at: String },
    NoNetwork { reason: String },
    Expired,
    Paired,
    Locked,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ProviderKeyHealth {
    #[default]
    Unchecked,
    Ready,
    Authentication,
    Billing,
    RateLimited,
    Unavailable,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ProviderKeyView {
    pub provider: ProviderId,
    pub set: bool,
    #[serde(default)]
    pub health: ProviderKeyHealth,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct LanView {
    pub enabled: bool,
    pub address: Option<String>,
    pub host: Option<String>,
    pub url: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ProductInfo {
    pub name: String,
    pub identifier: String,
    pub version: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DesktopStatus {
    pub product: ProductInfo,
    pub sidecars: Vec<SidecarView>,
    pub node: NodeLinkView,
    pub harnesses: Vec<HarnessInfo>,
    pub claude: ClaudeCli,
    pub phone: PhonePairing,
    pub keys: Vec<ProviderKeyView>,
    pub lan: LanView,
    pub data_dir: String,
    /// M5.1: which credential the shell holds for the main window.
    pub credential: CredentialView,
    /// M5.2: one per login provider the node can offer.
    pub logins: Vec<LoginView>,
}

/// M5.2: one login as the setup window shows it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct LoginView {
    pub provider: LoginProvider,
    pub state: LoginState,
    pub sign_in: SignIn,
    /// The harnesses this login serves on this node: the compiled pairs, narrowed by the login
    /// policy and by what is installed.
    pub used_by: Vec<HarnessId>,
    /// Sessions launched without the sandbox profile, which block a sign-in.
    pub unsandboxed_live: u32,
    /// Why the state reads `unavailable` when the broker knows, or a boot-finished sign-out that
    /// was unproven.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub detail: Option<LoginDetail>,
    /// Sign out is offered whatever `state` says, `expired` and `sandbox_failed` included.
    #[serde(default)]
    pub sign_out_offered: bool,
}

/// Phase 2 adds `Terminal { command }` for the Claude login.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[serde(tag = "t", rename_all = "snake_case")]
#[ts(export)]
pub enum SignIn {
    /// A ChatGPT sign-in waiting in the browser. Held in memory, never in run/state.json.
    Browser { url: String },
    Idle,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum LoginDetail {
    /// The grant's key cannot be read now.
    Locked,
    /// The grant's key is confirmed gone.
    KeyGone,
    /// A `Stopped` refresh and no valid access token.
    RefreshStopped,
    /// A Check the backoff or the hourly refresh cap held back.
    Backoff,
    /// `signed_out` after a boot finished an unproven sign-out.
    RevokeFailed,
}

/// The `chatgpt_sign_in` IPC argument. The `set_login` IPC takes `SetLoginRequest` for `check`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ChatgptSignInRequest {
    pub consent_background_use: bool,
}

/// The `chatgpt_sign_out` IPC argument (online, or `--offline` when the node is down).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ChatgptSignOutRequest {
    pub forget_registration: bool,
    pub without_revoking: bool,
}

/// M5.1 (docs/M5.1-PLAN.md §1.4): where the desktop credential is kept at rest.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SecretStoreKind {
    Keychain,
    SecretService,
}

/// Where this desktop's approvals can be given, from its live permissions.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ApprovalsAt {
    Here,
    PhoneOnly,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "t", rename_all = "snake_case")]
#[ts(export)]
pub enum ViewReason {
    NoSecretStore { detail: String },
    /// The store is there but would not keep a desktop credential this run claimed; the claim is revoked.
    StoreRefused { store: SecretStoreKind, detail: String },
    Chosen,
}

/// What the setup window and `run/state.json` show about the credential; no variant holds a value.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "t", rename_all = "snake_case")]
#[ts(export)]
pub enum CredentialView {
    Checking,
    Full { device: DeviceId, store: SecretStoreKind, approvals: ApprovalsAt },
    View { device: DeviceId, reason: ViewReason },
    /// No usable credential and the desktop bootstrap is dead: a phone code or Reset pairing.
    NeedsCode { reason: String },
    Failed { reason: String },
}

/// `claim_code`: a `desktop` code typed into the setup window, `<4 digits>-<12 digits>`.
#[derive(Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(remote = "Self")]
#[ts(export)]
pub struct ClaimCodeRequest {
    #[serde(deserialize_with = "pairing_code")]
    pub code: String,
}

impl std::fmt::Debug for ClaimCodeRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClaimCodeRequest").field("code", &"<redacted>").finish()
    }
}

fn pairing_code<'de, D: serde::Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let s = String::deserialize(d)?;
    let b = s.as_bytes();
    let ok = b.len() == 17 && b[4] == b'-' && b.iter().enumerate().all(|(i, c)| i == 4 || c.is_ascii_digit());
    if ok { Ok(s) } else { Err(serde::de::Error::custom("a code is 4 digits, a dash and 12 digits")) }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "t", rename_all = "snake_case")]
#[ts(export)]
pub enum ClaimCodeReply {
    Claimed { device: DeviceId },
    Rejected { reason: String },
}

crate::object_only!(ClaimCodeRequest, LoginView, SignIn, ChatgptSignInRequest, ChatgptSignOutRequest);

#[derive(Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SetProviderKeyRequest {
    pub provider: ProviderId,
    pub key: String,
}

impl std::fmt::Debug for SetProviderKeyRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SetProviderKeyRequest").field("provider", &self.provider).field("key", &"<redacted>").finish()
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "t", rename_all = "snake_case")]
#[ts(export)]
pub enum SetProviderKeyReply {
    Saved { provider: ProviderId },
    Rejected { reason: String },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DeleteProviderKeyRequest {
    pub provider: ProviderId,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "t", rename_all = "snake_case")]
#[ts(export)]
pub enum DeleteProviderKeyReply {
    Deleted { provider: ProviderId },
    Rejected { reason: String },
}

/// `<app-data>/run/state.json`. `phone` is a `PhoneState`, so a pairing code has no field here.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct RunState {
    pub pid: u32,
    pub port: u16,
    pub lan: LanView,
    pub sidecars: Vec<SidecarView>,
    pub node: NodeLinkView,
    pub harnesses: Vec<HarnessInfo>,
    pub phone: crate::PhoneState,
    pub claude: ClaudeCli,
    pub credential: CredentialView,
}

/// One `STATUS <json>` line on `alethio-node serve --status-lines` stdout.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "t", rename_all = "snake_case")]
#[ts(export)]
pub enum NodeStatusLine {
    Link { state: LinkState, node: NodeId },
    Harnesses { harnesses: Vec<HarnessInfo> },
    Peer { verified: bool, detail: Option<String> },
}
