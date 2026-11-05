# Desktop shell (deferred)

The Tauri desktop app is not part of M1. M1 ships the phone PWA, the control plane on
workerd and the `alethio-node` execution node; see `docs/M1-PLAN.md` §9.

This directory is not a workspace member. It has no `package.json` and no `Cargo.toml`,
so neither pnpm nor Cargo builds anything here.

## Why it waits

- **Build cost.** Tauri needs system packages (`libwebkit2gtk-4.1-dev` and others) that
  the M1 test environment does not install.
- **What it must bundle.** A desktop install has to run workerd as a sidecar, manage the
  node's lifecycle (`enroll`, `serve`, restart), and ship Node.js plus the pinned Claude
  ACP adapter. Today the node runs from the repo checkout.
- **Approvals on the same machine.** Under the M1 threat model (`docs/M1-PLAN.md` §3) the
  harness runs as the same OS user as the node and can read any file that user can read.
  A device credential stored by a desktop webview on that machine would be readable by
  the agent, which could then approve its own tool calls.

## Entry conditions

The desktop shell starts once one of these holds:

1. The harness runs isolated (a separate OS user or a sandbox), so it cannot read the
   desktop's device credential. The desktop can then enroll as a device and approve.
2. The desktop ships view-only first. It shows sessions and events but holds no
   credential that can approve, create sessions or mint pairing codes.
