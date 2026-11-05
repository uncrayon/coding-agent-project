import type { ApprovalFloor, HarnessId } from "@alethio/protocol";
import { useState } from "preact/hooks";
import type { Effort, HarnessInfo, NodeSummary } from "@alethio/protocol";
import { api, requestId, ulidOf } from "../api.ts";
import type { Navigate } from "../main.tsx";

interface Picks {
  harness: HarnessId | null;
  model: string | null;
  effort: Effort | null;
}

interface Choice {
  node: NodeSummary | undefined;
  harness: HarnessInfo | null;
  model: string | null;
  effort: Effort | null;
  /** Models the gateway knows but cannot call (no key on the node). */
  unavailable: Set<string>;
}

/**
 * What the user picked, corrected against what the node offers: a harness that is ready, a model
 * that harness speaks and the gateway can call, and an effort the harness maps (null = its default).
 */
function choose(nodes: NodeSummary[], want: Picks): Choice {
  const node = nodes.find((n) => n.online) ?? nodes[0];
  const unavailable = new Set(node?.capabilities.gateway.models.filter((m) => !m.available).map((m) => m.id));
  const ready = node?.capabilities.harnesses.filter((h) => h.state === "ready") ?? [];
  const harness = ready.find((h) => h.id === want.harness) ?? ready[0] ?? null;
  const models = harness?.models.filter((m) => !unavailable.has(m)) ?? [];
  const model = models.find((m) => m === want.model) ?? models[0] ?? null;
  const effort = want.effort && harness?.efforts.includes(want.effort) ? want.effort : null;
  return { node, harness, model, effort, unavailable };
}

interface Option {
  value: string;
  label: string;
  disabled?: boolean;
}

function Picker({ testid, label, options, value, onPick }: { testid: string; label: string; options: Option[]; value: string | null; onPick: (v: string) => void }) {
  return (
    <div class="picker">
      <span class="picker-label">{label}</span>
      <div class="chips" role="radiogroup" aria-label={label} data-testid={testid}>
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            role="radio"
            class="chip pick mono"
            aria-checked={o.value === value}
            data-value={o.value}
            disabled={o.disabled}
            onClick={() => onPick(o.value)}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

const DEFAULT_EFFORT = "default";

/** Which floors each harness's launch config can enforce (M3 P0); the control plane checks again. */
const FLOORS: Record<string, ApprovalFloor[]> = { "claude-code": ["per_tool", "escalation", "none"], codex: ["escalation", "none"], dsh: ["none"], pi: ["none"] };
const FLOOR_LABEL: Record<ApprovalFloor, string> = { per_tool: "ask for every tool", escalation: "ask outside the sandbox", none: "never ask" };

export function NewTask({ nav, nodes }: { nav: Navigate; nodes: NodeSummary[] | null }) {
  const [prompt, setPrompt] = useState("");
  const [clientRequestId] = useState(requestId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [want, setWant] = useState<Picks>({ harness: null, model: null, effort: null });
  const [floor, setFloor] = useState<ApprovalFloor>("escalation");
  const pick = nodes ? choose(nodes, want) : null;
  const ready = pick?.node && pick.harness && pick.model ? { node: pick.node, harness: pick.harness, model: pick.model } : null;
  const notReady = pick?.node?.capabilities.harnesses.filter((h) => h.state !== "ready") ?? [];
  const enforceable = pick?.harness ? (FLOORS[pick.harness.id] ?? ["none"]) : [];
  const effectiveFloor: ApprovalFloor = enforceable.includes(floor) ? floor : (enforceable[0] ?? "none");

  const start = async (e: Event) => {
    e.preventDefault();
    if (busy || !ready || !prompt.trim()) return;
    setBusy(true);
    setError(null);
    const r = await api.create({
      client_request_id: clientRequestId,
      prompt,
      node: ready.node.node,
      harness: ready.harness.id,
      model: ready.model,
      effort: pick!.effort,
      repo: { provider: "node_local", node: ready.node.node, name: "scratch" },
      approval_floor: effectiveFloor,
    });
    if (r.ok) return nav(`/s/${ulidOf(r.value.session)}`);
    setBusy(false);
    setError(`Could not start the session (${r.failure.error}).`);
  };

  const hint =
    nodes === null
      ? "Loading nodes"
      : !pick?.node
        ? "No node is paired."
        : !pick.node.online
          ? `Waiting for ${pick.node.name} to connect.`
          : !ready
            ? `${pick.node.name} has no ready harness with a model the gateway can call.`
            : null;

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
          rows={4}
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
          <span class="chip mono">scratch</span>
        </div>
        {pick?.node && (
          <>
            <Picker
              testid="pick-harness"
              label="Harness"
              value={pick.harness?.id ?? null}
              options={pick.node.capabilities.harnesses.map((h) => ({ value: h.id, label: h.id, disabled: h.state !== "ready" }))}
              onPick={(v) => setWant({ ...want, harness: v as HarnessId })}
            />
            {notReady.map((h) => (
              <p key={h.id} class="muted small" data-testid="harness-unready" data-harness={h.id}>
                {h.id}: {h.detail ?? h.state.replace("_", " ")}
              </p>
            ))}
            {pick.harness?.approval_model === "none" && (
              <p class="warn small" data-testid="no-approvals">
                Runs tools without asking
              </p>
            )}
            {pick.harness && (
              <>
                <Picker
                  testid="pick-model"
                  label="Model"
                  value={pick.model}
                  options={pick.harness.models.map((m) => ({ value: m, label: m, disabled: pick.unavailable.has(m) }))}
                  onPick={(v) => setWant({ ...want, model: v })}
                />
                <Picker
                  testid="pick-floor"
                  label="Approvals for the whole agent tree"
                  value={effectiveFloor}
                  options={(["per_tool", "escalation", "none"] as const).map((f) => ({ value: f, label: FLOOR_LABEL[f], disabled: !FLOORS[pick.harness!.id]?.includes(f) }))}
                  onPick={(v) => setFloor(v as ApprovalFloor)}
                />
                <Picker
                  testid="pick-effort"
                  label="Effort"
                  value={pick.effort ?? DEFAULT_EFFORT}
                  options={[{ value: DEFAULT_EFFORT, label: DEFAULT_EFFORT }, ...pick.harness.efforts.map((x) => ({ value: x, label: x }))]}
                  onPick={(v) => setWant({ ...want, effort: v === DEFAULT_EFFORT ? null : (v as Effort) })}
                />
              </>
            )}
          </>
        )}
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
