import type { CreateSessionRequest, NodeSummary } from "@alethio/protocol";
import { useState } from "preact/hooks";
import { api, requestId, ulidOf } from "../api.ts";
import type { Navigate } from "../main.tsx";

/** M1 offers one choice each: the first online node (else the first node) and its first harness and model. */
function choose(nodes: NodeSummary[]) {
  const node = nodes.find((n) => n.online) ?? nodes[0];
  const harness = node?.capabilities.harnesses[0];
  const model = harness?.models[0];
  return { node, ready: node && harness && model ? { node, harness, model } : null };
}

export function NewTask({ nav, nodes }: { nav: Navigate; nodes: NodeSummary[] | null }) {
  const [prompt, setPrompt] = useState("");
  const [clientRequestId] = useState(requestId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pick = nodes ? choose(nodes) : null;
  const ready = pick?.ready ?? null;

  const start = async (e: Event) => {
    e.preventDefault();
    if (busy || !ready || !prompt.trim()) return;
    setBusy(true);
    setError(null);
    const body: CreateSessionRequest = {
      client_request_id: clientRequestId,
      prompt,
      node: ready.node.node,
      harness: ready.harness.id,
      model: ready.model,
      repo: { provider: "node_local", node: ready.node.node, name: "scratch" },
    };
    const r = await api.create(body);
    if (r.ok) return nav(`/s/${ulidOf(r.value.session)}`);
    setBusy(false);
    setError(`Could not start the session (${r.failure.error}).`);
  };

  const hint = nodes === null ? "Loading nodes" : !pick?.node ? "No node is paired." : !ready ? `Waiting for ${pick.node.name} to connect.` : null;

  return (
    <div class="scrim" onClick={(e) => e.target === e.currentTarget && nav("/")}>
      <form class="sheet" data-testid="new-task-sheet" onSubmit={start}>
        <div class="sheet-head">
          <h2>New task</h2>
          <button type="button" class="btn ghost" onClick={() => nav("/")}>
            Cancel
          </button>
        </div>
        <textarea
          data-testid="prompt"
          class="prompt-input"
          rows={5}
          placeholder="What should the agent do?"
          aria-label="Prompt"
          value={prompt}
          onInput={(e) => setPrompt(e.currentTarget.value)}
        />
        <div class="chips" aria-label="Where it runs">
          <span class="chip" data-testid="chip-node">
            <span class={`dot ${pick?.node?.online ? "on" : ""}`} />
            {pick?.node?.name ?? "no node"}
          </span>
          <span class="chip mono">{ready?.harness.id ?? "harness"}</span>
          <span class="chip mono">{ready?.model ?? "model"}</span>
          <span class="chip mono">scratch</span>
        </div>
        {hint && <p class="muted small">{hint}</p>}
        {error && (
          <p class="form-error" role="alert">
            {error}
          </p>
        )}
        <button data-testid="start" class="btn primary wide" type="submit" disabled={busy || !ready || !prompt.trim()}>
          {busy ? "Starting" : "Start"}
        </button>
      </form>
    </div>
  );
}
