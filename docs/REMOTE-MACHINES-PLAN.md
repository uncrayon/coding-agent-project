# Remote machines: plan

Goal: an agent can send part of its work to another computer (an SSH host, an
EC2 instance) that holds no model key and no login, and the work comes back.

State on 2026-12-30, measured with two containers and a fake model: a child
session runs on a second machine and sees its parent's uncommitted files. The
rest does not hold up. Work is lost in two cases, a machine's token reaches
every repo, project folders cannot leave the user's computer, and there is no
SSH setup.

## Steps

1. **Work comes back, and a machine can be cut off.** This document, §1.
2. **Project folders.** A task started on a local folder can use other
   machines. The app imports the project into the repo remote itself, and the
   user reviews and accepts the result back into the folder.
3. **Add a machine over SSH.** The user types `user@host`. The app uses the
   system `ssh` and the user's own SSH login, installs a pinned Linux bundle,
   and enrolls the machine. Model keys stay on the user's computer: a proxy
   there adds the key to each call and enforces the spending cap.
4. **EC2 start and stop,** with the AWS login kept at home. Until then a
   running EC2 machine is an SSH host.

Remote agents stop when the user's computer sleeps, because the control plane
and the key are there. Moving them to an always-on machine is separate work.

## 1. Step 1

### 1.1 Returning work

- The checkpoint stays at session end. For a session in its own clone (the
  repo provider), a clean tree whose HEAD moved gets an empty checkpoint
  commit, so commits the agent made itself are pushed. Sessions in the user's
  own repository keep the M1 rule: a clean tree gives only `status`.
- HEAD on another branch: the node moves `alethio/<ulid>` to it when that loses
  nothing. Otherwise it reports an error and commits nothing.
- A push is retried with backoff inside one 90 s deadline, off the async
  workers. A push that still fails is an `error` event, not a log line.
- Crash recovery does not push. It reports that the branch was not pushed.
- SwarmDO holds a repo-backed child's result until the child's session ends,
  or until 120 s after its close with no news from its machine. A cancelled
  child still counts as finished at once.
- The parent reads one line before the result: the branch, the commit and the
  command that gets them, or `work not returned: <reason>`. The verdict still
  judges the brief; this line judges delivery.
- A parent held in `agents__wait` gets the verdict and the reason in that
  reply: the engine runs before waiters are settled.

### 1.2 The agent's own git

- The loopback git endpoint also accepts a process that the token's own harness
  started, found by walking parents to the session's leader. The gateway and
  the MCP hub still require the process group, so a shell command cannot act
  past the harness's approvals.
- Each harness leads a kernel session of its own (`setsid`), so no other
  process can join its group.
- An orphan of a detached shell is refused, with a sentence git prints.

### 1.3 What a machine's token reaches

- Every git request names a session. It is served only when that session is on
  the calling machine, is on that repo, and ended less than 24 h ago or not at
  all. A machine with a current session can read the whole repo.
- `import` (whole-repo push and clone) is for the home machine: the first one
  enrolled, or the first one enrolled after the last home was removed.
- Only an import moves trunk. This matches ARCHITECTURE §7.2 and corrects
  M4-PLAN §1.8 and §3.
- A fork must stay on the spawner's own repo.

### 1.4 Remove machine

- `DELETE /api/nodes/<ulid>`, permission `act` (it only lowers power). The
  token is refused at once, the link closes, the name is free again.
- Every live session on the machine ends `failed`, queued ones included. Live
  children of those sessions are stopped. Parents are told.
- Late events from the machine are refused.
- The machine Alethio itself runs on cannot be removed on a desktop install.
- Cloudflare teardown removes its machines too.

### 1.5 Not in this step

- A harness that crashes still loses uncommitted work; the parent is told.
- A child on a compromised machine can start agents on the other machines the
  user allowed for that task.
- The checkpoint push has no secret scan, as today.
- A child stopped by its parent or by a limit while still queued gets no
  command, so a machine that had started it and lost the `job_ack` is not told.
  A person's Stop on that child is.
- Dolt checkpoints have the clean-tree gap. They never leave their machine.
