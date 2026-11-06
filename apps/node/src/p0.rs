//! The P0 outcomes of docs/M4-P0.md that the node reads, as data. A probe rerun that changes one
//! changes it here and in apps/control-plane/src/p0.ts.

/// The largest pack the repo remote takes (row 13: 64 MiB indexed on Cloudflare, halved, capped at 32 MiB).
pub const PACK_MAX_BYTES: u64 = 32 << 20;
/// The largest inflated object the repo remote takes (row 13: 32 MiB passed, halved, capped at 16 MiB).
pub const OBJECT_MAX_BYTES: u64 = 16 << 20;
/// Row 10: `/proc/<pid>/cgroup` names the container id, so container peers are cross-checked by cgroup too.
pub const CGROUP_CROSS_CHECK: bool = true;
/// Row 11: the SHA-256 of `/usr/local/bin/dolt` in the pinned `dolthub/dolt` image (also in scripts/e2e/images.json).
pub const DOLT_SHA256: &str = "a499444dc13400b9b8119a986ac3c749278f8b0f574c3ca6d72279eafe5d39a2";
/// Row 9: the harnesses node 2's image carries; claude-code needs the native `claude` CLI, which the image lacks.
pub const NODE2_HARNESSES: [&str; 3] = ["codex", "dsh", "pi"];
