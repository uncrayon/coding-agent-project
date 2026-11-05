#!/usr/bin/env bash
# One real Claude Code turn on deepseek-flash through alethio-node's supervisor, with every
# approval allowed (run-once, feature test-auto-allow). Spends one small model turn.
# Env overrides: ALETHIO_HARNESS_DIR (default apps/node/harness), ALETHIO_CLAUDE_BIN.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/.." && pwd)
harness_dir=${ALETHIO_HARNESS_DIR:-$root/apps/node/harness}
adapter=$harness_dir/claude-code/node_modules/@agentclientprotocol/claude-agent-acp
claude_bin=${ALETHIO_CLAUDE_BIN:-$(command -v claude)}
if [ ! -f "$adapter/package.json" ]; then
  echo "RESULT BLOCKED adapter not installed at $adapter (pnpm install --frozen-lockfile, or set ALETHIO_HARNESS_DIR)"
  exit 1
fi

cargo build -q --manifest-path "$root/Cargo.toml" -p alethio-node --features test-auto-allow --target-dir "$root/target/test-auto-allow"
bin=$root/target/test-auto-allow/debug/alethio-node

run=$(mktemp -d "${TMPDIR:-/tmp}/alethio-smoke-XXXXXX")
mkdir -p "$run/home"
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$run/home" \
  HTTPS_PROXY="${HTTPS_PROXY:-}" https_proxy="${https_proxy:-}" HTTP_PROXY="${HTTP_PROXY:-}" http_proxy="${http_proxy:-}" \
  NO_PROXY="${NO_PROXY:-}" no_proxy="${no_proxy:-}" NODE_EXTRA_CA_CERTS="${NODE_EXTRA_CA_CERTS:-}" SSL_CERT_FILE="${SSL_CERT_FILE:-}" \
  ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic ANTHROPIC_AUTH_TOKEN=proxy-injected \
  "$bin" run-once --data "$run/data" --work-root "$run/work" --model deepseek-flash \
  --prompt "create hello.txt containing hi" \
  --harness-dir "$harness_dir" --claude-bin "$claude_bin" --node-bin "$(command -v node)" | tee "$run/run.out"

echo "OBSERVE versions: claude=$("$claude_bin" --version | cut -d' ' -f1) adapter=$(node -p "require('$adapter/package.json').version")"
python3 - "$run" <<'EOF'
import json, os, sqlite3, subprocess, sys
run = sys.argv[1]
facts = {}
for line in open(f"{run}/run.out"):
    if line.startswith("RUN "):
        facts.update(kv.split("=", 1) for kv in line[4:].split())
session, worktree = facts["session"], facts["worktree"]
db = sqlite3.connect(f"{facts['data']}/node.sqlite")
events = [json.loads(b) for (b,) in db.execute("SELECT body FROM outbox WHERE session = ? ORDER BY node_seq", (session,))]
eids = {e["eid"] for e in events}
types = [e["type"] for e in events]
hello = open(os.path.join(worktree, "hello.txt")).read() if os.path.exists(os.path.join(worktree, "hello.txt")) else None
served = [e["payload"]["served_model"] for e in events if e["type"] == "usage"]
ulid = session.split(":", 1)[1]
wire = [json.loads(l) for l in open(f"{facts['data']}/wire/{ulid}.jsonl")]
updates = [w for w in wire if w["method"] == "session/update"]
unmapped = [w for w in updates if w.get("eid") not in eids]
chunk_parts = sum(e["payload"]["parts"] for e in events if e["type"] == "message_chunk")
chunk_updates = sum(1 for w in updates if w["update"].get("sessionUpdate") in ("agent_message_chunk", "agent_thought_chunk"))
last = events[-1] if events else {}
ws = [e for e in events if e["type"] == "workspace"]
git = lambda *a: subprocess.run(["git", "-C", worktree, *a], capture_output=True, text=True).stdout.strip()
trailers = git("log", "-1", "--format=%(trailers:only,unfold)").splitlines()
obs = {
    "mode": facts["mode"],
    "hello_txt": (hello or "").strip() if hello is not None else "missing",
    "approvals": types.count("approval_request"),
    "served_model": served[-1] if served else "none",
    "wire_updates_mapped": "all" if updates and not unmapped else f"missing={len(unmapped)} of {len(updates)}",
    "chunk_parts_equal_chunk_updates": chunk_parts == chunk_updates,
    "state": facts["state"],
    "last_event": f'{last.get("type")} {json.dumps(last.get("payload"))}',
    "trailers": " | ".join(trailers),
    "causation_is_status_eid": bool(ws) and ws[-1]["causation_id"] == last.get("eid") and f'Causation-Id: {last.get("eid")}' in trailers,
    "types": " ".join(f"{t}={types.count(t)}" for t in sorted(set(types))),
}
for k, v in obs.items():
    print(f"OBSERVE {k}: {v}")
ok = (obs["mode"] == "default" and obs["hello_txt"] == "hi" and obs["approvals"] >= 1 and obs["served_model"] == "deepseek-flash"
      and obs["wire_updates_mapped"] == "all" and obs["chunk_parts_equal_chunk_updates"] and obs["state"] == "done" and obs["causation_is_status_eid"])
print("RESULT", "PASS" if ok else "FAIL")
sys.exit(0 if ok else 1)
EOF
