import type { ApprovalFloor, HarnessId, NodeId, NodeView, RepoRef, WorkspaceProviderId } from "@alethio/protocol";
import { useState } from "preact/hooks";
import type { Effort, HarnessInfo } from "@alethio/protocol";
import { api, requestId, ulidOf, type Failure, type RepoSummary } from "../api.ts";
import { firstUseSeen, label, markFirstUse, modelGroups, readLast, refusalWords, selectModel, sourceOf, writeLast, type Group, type Selected } from "../logins.ts";
import { usePoll } from "../poll.ts";
import type { Navigate } from "../main.tsx";

interface Picks {
  harness: HarnessId | null;
  model: Selected | null;
  effort: Effort | null;
  /** "any": the control plane places it (§1.6); null: the first online machine. */
  machine: NodeId | "any" | null;
  workspace: WorkspaceProviderId | null;
}

interface Choice {
  node: NodeView | undefined;
  any: boolean;
  workspaces: WorkspaceProviderId[];
  workspace: WorkspaceProviderId | null;
  harness: HarnessInfo | null;
  groups: Group[];
  /** The chip that is picked, in whichever group it is. */
  model: Selected | null;
  effort: Effort | null;
}

/**
 * What the user picked, corrected against what the node offers: a harness that is ready, a model
 * that harness speaks and the gateway can call, and an effort the harness maps (null = its default).
 */
const IMPLIED = [{ provider: "git-worktree" as const, ready: true, detail: null }];
const readyWorkspaces = (n: NodeView) => (n.capabilities.workspaces ?? IMPLIED).filter((w) => w.ready).map((w) => w.provider);

function choose(nodes: NodeView[], want: Picks): Choice {
  const any = want.machine === "any";
  const node = (want.machine && !any ? nodes.find((n) => n.node === want.machine) : undefined) ?? nodes.find((n) => n.online) ?? nodes[0];
  const pool = any ? nodes.filter((n) => n.online) : node ? [node] : [];
  const unavailable = new Set(pool.flatMap((n) => n.capabilities.gateway.models.filter((m) => !m.available).map((m) => m.id)));
  const ready = [...new Map(pool.flatMap((n) => n.capabilities.harnesses.filter((h) => h.state === "ready")).map((h) => [h.id, h])).values()];
  const harness = ready.find((h) => h.id === want.harness) ?? ready[0] ?? null;
  const groups = harness ? modelGroups({ harness: harness.id, gateway: harness.models, keyless: unavailable, pool, any, paired: nodes.length }) : [];
  const model = harness ? selectModel(groups, want.model, readLast(harness.id)) : null;
  const effort = want.effort && harness?.efforts.includes(want.effort) ? want.effort : null;
  // Only the repo remote is not bound to a machine, so "any capable machine" offers only it.
  const workspaces = any ? (pool.some((n) => readyWorkspaces(n).includes("repo")) ? ["repo" as const] : []) : node ? readyWorkspaces(node) : [];
  const workspace = workspaces.find((w) => w === want.workspace) ?? workspaces[0] ?? null;
  return { node, any, workspaces, workspace, harness, groups, model, effort };
}

const WORKSPACE_LABEL: Record<WorkspaceProviderId, string> = { "git-worktree": "local repo", repo: "repo remote", container: "container", dolt: "Dolt database" };

/** The workspace a create names: node-bound ones on the chosen machine, the repo remote at its trunk. */
function repoOf(w: WorkspaceProviderId, node: NodeId, repos: RepoSummary[]): RepoRef {
  switch (w) {
    case "git-worktree":
      return { provider: "node_local", node, name: "scratch" };
    case "container":
      return { provider: "container", node, name: "scratch" };
    case "dolt":
      return { provider: "dolt", node, db: "scratch" as never };
    case "repo": {
      const r = repos[0];
      return { provider: "remote", repo: (r?.repo ?? "app") as never, base: `refs/heads/${r?.trunk ?? "main"}` as never };
    }
  }
}

let draft = "";
/** A prompt for the next New task sheet (the Inbox's Start). */
export function setDraft(text: string): void {
  draft = text;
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

function ModelGroups({ groups, model, onPick }: { groups: Group[]; model: Selected | null; onPick: (s: Selected) => void }) {
  return (
    <div class="picker" data-testid="pick-model">
      <span class="picker-label">Model</span>
      {groups.map((g) => (
        <div key={g.source} class="model-group" data-testid="model-group" data-source={g.source} data-enabled={String(g.enabled)}>
          <span class="group-title">{g.title}</span>
          {g.chips.length > 0 && (
            <div class="chips" role="radiogroup" aria-label={g.title}>
              {g.chips.map((c) => (
                <button
                  key={c.slug}
                  type="button"
                  role="radio"
                  class="chip pick mono"
                  aria-checked={model?.source === g.source && model.model === c.slug}
                  data-value={c.slug}
                  data-source={g.source}
                  disabled={!c.enabled}
                  onClick={() => onPick({ source: g.source, model: c.slug })}
                >
                  {c.slug}
                </button>
              ))}
            </div>
          )}
          {g.note && (
            <span class="muted small" data-testid="model-group-note">
              {g.note}
            </span>
          )}
          {g.reasons.map((r) => (
            <p key={r.text} class="muted small" data-testid="model-group-reason" data-reason={r.code}>
              {r.text}
            </p>
          ))}
        </div>
      ))}
    </div>
  );
}

function createFailure(f: Failure, where: string): string {
  return f.error === "login_unavailable" ? refusalWords(f.provider, f.why, where) : `Could not start the session (${f.error}).`;
}

/** Which floors each harness's launch config can enforce (M3 P0); the control plane checks again. */
const FLOORS: Record<string, ApprovalFloor[]> = { "claude-code": ["per_tool", "escalation", "none"], codex: ["escalation", "none"], dsh: ["none"], pi: ["none"] };
const FLOOR_LABEL: Record<ApprovalFloor, string> = { per_tool: "ask for every tool", escalation: "ask outside the sandbox", none: "never ask" };

export function NewTask({ nav, nodes }: { nav: Navigate; nodes: NodeView[] | null }) {
  const [prompt, setPrompt] = useState(() => {
    const d = draft;
    draft = "";
    return d;
  });
  const [clientRequestId] = useState(requestId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [want, setWant] = useState<Picks>({ harness: null, model: null, effort: null, machine: null, workspace: null });
  const [allowOthers, setAllowOthers] = useState(false);
  const [followUps, setFollowUps] = useState(true);
  const [floor, setFloor] = useState<ApprovalFloor>("escalation");
  const { value: repos } = usePoll<RepoSummary[]>(() => api.repos(), []);
  const pick = nodes ? choose(nodes, want) : null;
  const ready = pick?.node && pick.harness && pick.model && pick.workspace ? { node: pick.node, harness: pick.harness, model: pick.model, workspace: pick.workspace } : null;
  const notReady = pick?.node?.capabilities.harnesses.filter((h) => h.state !== "ready") ?? [];
  const enforceable = pick?.harness ? (FLOORS[pick.harness.id] ?? ["none"]) : [];
  const effectiveFloor: ApprovalFloor = enforceable.includes(floor) ? floor : (enforceable[0] ?? "none");

  const start = async (e: Event) => {
    e.preventDefault();
    if (busy || !ready || !prompt.trim()) return;
    if (ready.model.source !== "gateway" && !firstUseSeen(ready.model.source)) return setConfirming(true);
    await submit();
  };

  const submit = async () => {
    if (busy || !ready) return;
    setConfirming(false);
    setBusy(true);
    setError(null);
    const r = await api.create({
      client_request_id: clientRequestId,
      prompt,
      node: pick!.any ? null : ready.node.node,
      harness: ready.harness.id,
      model: ready.model.model,
      source: sourceOf(ready.model.source),
      effort: pick!.effort,
      repo: repoOf(ready.workspace, ready.node.node, repos ?? []),
      approval_floor: effectiveFloor,
      conversation: followUps,
      ...(allowOthers ? { nodes: "any" } : {}),
    });
    if (r.ok) {
      writeLast(ready.harness.id, ready.model);
      return nav(`/s/${ulidOf(r.value.session)}`);
    }
    setBusy(false);
    setError(createFailure(r.failure, pick!.any ? "your computers" : ready.node.name));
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
        {nodes && nodes.length > 0 && (
          <Picker
            testid="new-task-node"
            label="Machine"
            value={pick?.any ? "any" : (pick?.node?.node ?? null)}
            options={[{ value: "any", label: "Any capable machine" }, ...nodes.map((n) => ({ value: n.node, label: n.online ? n.name : `${n.name} (offline)` }))]}
            onPick={(v) => setWant({ ...want, machine: v as NodeId | "any" })}
          />
        )}
        {pick?.node && (
          <Picker
            testid="new-task-workspace"
            label="Workspace"
            value={pick.workspace}
            options={pick.workspaces.map((w) => ({ value: w, label: w === "repo" ? `${WORKSPACE_LABEL[w]} ${repos?.[0]?.repo ?? "app"}@${repos?.[0]?.trunk ?? "main"}` : WORKSPACE_LABEL[w] }))}
            onPick={(v) => setWant({ ...want, workspace: v as WorkspaceProviderId })}
          />
        )}
        {nodes && nodes.length > 1 && (
          <label class="small check">
            <input type="checkbox" data-testid="new-task-allow-machines" checked={allowOthers} onChange={(e) => setAllowOthers(e.currentTarget.checked)} /> Let agents use my other machines
          </label>
        )}
        {pick?.node && (
          <>
            <Picker
              testid="pick-harness"
              label="Harness"
              value={pick.harness?.id ?? null}
              options={(pick.any ? [...new Map(nodes!.flatMap((n) => n.capabilities.harnesses).map((h) => [h.id, h])).values()] : pick.node.capabilities.harnesses).map((h) => ({
                value: h.id,
                label: h.id,
                disabled: pick.any ? !nodes!.some((n) => n.online && n.capabilities.harnesses.some((x) => x.id === h.id && x.state === "ready")) : h.state !== "ready",
              }))}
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
                <ModelGroups groups={pick.groups} model={pick.model} onPick={(m) => setWant({ ...want, model: m })} />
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
        <label class="small check">
          <input type="checkbox" data-testid="new-task-follow-ups" checked={followUps} onChange={(e) => setFollowUps(e.currentTarget.checked)} /> Keep it open for follow-ups
        </label>
        {hint && <p class="muted small">{hint}</p>}
        {confirming && ready && ready.model.source !== "gateway" && (
          <section class="first-use" role="alertdialog" aria-labelledby="first-use-title" data-testid="login-first-use">
            <h3 id="first-use-title">{label(ready.model.source, "first_use")}</h3>
            <p>{label(ready.model.source, "first_use_body")}</p>
            <p class="muted small">{label(ready.model.source, "spend")}</p>
            <button
              type="button"
              class="btn primary wide"
              data-testid="login-first-use-confirm"
              onClick={() => {
                if (ready.model.source !== "gateway") markFirstUse(ready.model.source);
                void submit();
              }}
            >
              {label(ready.model.source, "first_use_ok")}
            </button>
          </section>
        )}
        {error && (
          <p class="form-error" role="alert">
            {error}
          </p>
        )}
        <button data-testid="start" class="btn primary wide" type="submit" disabled={busy || !ready || !prompt.trim() || confirming}>
          {busy ? "Starting" : "Start"}
        </button>
      </form>
    </div>
  );
}
