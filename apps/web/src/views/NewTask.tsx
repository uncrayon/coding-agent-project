import type { ApprovalFloor, HarnessId, NodeId, NodeView, RepoRef, WorkspaceProviderId } from "@alethio/protocol";
import { useEffect, useRef, useState } from "preact/hooks";
import type { Effort, HarnessInfo } from "@alethio/protocol";
import { api, requestId, ulidOf, type Failure, type RepoSummary } from "../api.ts";
import { firstUseSeen, label, markFirstUse, modelGroups, readLast, refusalWords, selectModel, sourceOf, writeLast, type Group, type Selected } from "../logins.ts";
import { usePoll } from "../poll.ts";
import type { Navigate } from "../main.tsx";
import { HARNESS_NAMES } from "../Shell.tsx";
import { RECIPES, type Recipe } from "../recipes.ts";
import { transport } from "../transport.ts";
import { pickProject, projects, refreshProject, savedProjectChoice, type Project, type ProjectChoice } from "../projects.ts";
import { ApiHelperBudget, TaskBudget } from "../TaskBudget.tsx";
import { ManageLink } from "./ManageLink.tsx";
import { apiHelperTargets, capDollars, DEFAULT_TASK_CAP, helperLaunchProblem, parseHelperAllowance, parseTaskCap, providerName, taskLimits, type ApiHelperChoice, type ParsedCap, type SpendChoice } from "../task-budget.ts";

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

const WORKSPACE_LABEL: Record<WorkspaceProviderId, string> = { "git-worktree": "Practice workspace", repo: "repo remote", container: "container", dolt: "Dolt database" };

/** The workspace a create names: node-bound ones on the chosen machine, the repo remote at its trunk. */
function repoOf(w: WorkspaceProviderId, node: NodeId, repos: RepoSummary[], localName = "scratch"): RepoRef {
  switch (w) {
    case "git-worktree":
      return { provider: "node_local", node, name: localName };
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

function usePicker() {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => { if (e.target instanceof Node && !root.current?.contains(e.target)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", outside); document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", key); };
  }, [open]);
  return { open, setOpen, root };
}

function Picker({ testid, label, options, value, onPick }: { testid: string; label: string; options: Option[]; value: string | null; onPick: (v: string) => void }) {
  const { open, setOpen, root } = usePicker();
  return (
    <div class="picker task-picker" ref={root}>
      <button type="button" class="picker-trigger" aria-expanded={open} onClick={() => setOpen(!open)}><span>{label}</span><span>{options.find((o) => o.value === value)?.label ?? "Choose"} <small>⌄</small></span></button>
      <div class={`chips picker-options ${open ? "open" : ""}`} role="radiogroup" aria-label={label} data-testid={testid}>
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-label={o.label}
            class="chip pick mono"
            aria-checked={o.value === value}
            data-value={o.value}
            disabled={o.disabled}
            onClick={() => { onPick(o.value); setOpen(false); }}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

const DEFAULT_EFFORT = "default";

function ModelGroups({ groups, model, names, onPick }: { groups: Group[]; model: Selected | null; names: ReadonlyMap<string, string>; onPick: (s: Selected) => void }) {
  const { open, setOpen, root } = usePicker();
  return (
    <div class="picker task-picker model-picker" ref={root} data-testid="pick-model">
      <button type="button" class="picker-trigger" aria-expanded={open} onClick={() => setOpen(!open)}><span>Model</span><span>{model ? model.source === "gateway" ? names.get(model.model) ?? model.model : model.model : "Choose a model"} <small>⌄</small></span></button>
      <div class={`picker-options ${open ? "open" : ""}`}>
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
                  onClick={() => { onPick({ source: g.source, model: c.slug }); setOpen(false); }}
                >
                  {g.source === "gateway" && names.has(c.slug) ? <>{names.get(c.slug)} <small>{c.slug}</small></> : c.slug}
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
    </div>
  );
}

function createFailure(f: Failure, where: string): string {
  return f.error === "login_unavailable" ? refusalWords(f.provider, f.why, where) : `Could not start the session (${f.error}).`;
}

/** Which floors each harness's launch config can enforce (M3 P0); the control plane checks again. */
const FLOORS: Record<string, ApprovalFloor[]> = { "claude-code": ["per_tool", "escalation", "none"], codex: ["escalation", "none"], dsh: ["none"], opencode: ["per_tool", "escalation", "none"], pi: ["none"] };
const FLOOR_LABEL: Record<ApprovalFloor, string> = { per_tool: "ask for every tool", escalation: "ask outside the sandbox", none: "never ask" };

export function NewTask({ nav, nodes, high = false, recipe }: { nav: Navigate; nodes: NodeView[] | null; high?: boolean; recipe?: Recipe }) {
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
  const [projectChoice, setProjectChoice] = useState<ProjectChoice>({ kind: "unselected" });
  const selectedProject = projectChoice.kind === "project" ? projectChoice.project : null;
  const [projectList, setProjectList] = useState<Project[]>([]);
  const [localNode, setLocalNode] = useState<string | null>(null);
  const [showDetails, setShowDetails] = useState(false);
  const [picking, setPicking] = useState(false);
  const [spendChoice, setSpendChoice] = useState<SpendChoice>({ kind: "limited", draft: null });
  const [apiHelpers, setApiHelpers] = useState<ApiHelperChoice>({ kind: "disabled" });
  const defaultCap = high && recipe ? recipe.budgetNanousd : DEFAULT_TASK_CAP;
  const budgetValue = spendChoice.draft ?? capDollars(defaultCap);
  const native = transport() === "desktop";
  const rememberProject = (choice: ProjectChoice) => {
    setProjectChoice(choice);
    try {
      if (choice.kind === "unselected") localStorage.removeItem("alethio.project");
      else localStorage.setItem("alethio.project", choice.kind === "practice" ? "practice" : choice.project.id);
    } catch {}
  };
  useEffect(() => {
    if (!native) return;
    void projects().then((r) => { setProjectList(r.workspaces); setLocalNode(r.node); try { setProjectChoice(savedProjectChoice(r.workspaces, localStorage.getItem("alethio.project"))); } catch {} }).catch(() => {});
  }, []);
  const chooseFolder = async () => {
    setPicking(true); setError(null);
    try { const result = await pickProject(); if (result) { rememberProject({ kind: "project", project: result.workspace }); setLocalNode(result.node); setProjectList((old) => [...old.filter((p) => p.source !== result.workspace.source), result.workspace]); const local = nodes?.find((n) => n.node === result.node); if (local) setWant((old) => ({ ...old, machine: local.node, workspace: "git-worktree" })); } } catch (e) { setError(e instanceof Error ? e.message : "Could not select the project."); }
    finally { setPicking(false); }
  };
  const [floor, setFloor] = useState<ApprovalFloor>("escalation");
  const { value: repos } = usePoll<RepoSummary[]>(() => api.repos(), []);
  const pick = nodes ? choose(nodes, want) : null;
  const funding = pick?.model?.source;
  const chosenModel = pick?.model;
  const chosenHarness = pick?.harness?.id;
  const parentNodes = pick?.any ? (nodes ?? []).filter((node) => {
    if (!node.online || !chosenHarness || !chosenModel) return false;
    if (!pick.workspace || !readyWorkspaces(node).includes(pick.workspace)) return false;
    if (chosenModel.source !== "gateway" && !node.capabilities.features?.includes("logins")) return false;
    const harness = node.capabilities.harnesses.find((harness) => harness.id === chosenHarness && harness.state === "ready");
    if (!harness) return false;
    return chosenModel.source === "gateway" ? harness.models.includes(chosenModel.model) && node.capabilities.gateway.models.some((model) => model.id === chosenModel.model && model.available) : harness.logins?.some((login) => login.provider === chosenModel.source && login.state === "signed_in" && login.models.includes(chosenModel.model)) === true;
  }) : pick?.node ? [pick.node] : [];
  const remoteHelpers = allowOthers && pick?.workspace === "repo";
  const helperPools = remoteHelpers ? [(nodes ?? []).filter((node) => node.online && readyWorkspaces(node).includes("repo"))] : parentNodes.map((node) => [node]);
  const helperNodes = [...new Map(helperPools.flat().map((node) => [node.node, node])).values()];
  const helperAvailable = helperNodes.some((item) => item.online && item.capabilities.features?.includes("mixed_funding_v1"));
  const helperTargets = apiHelperTargets(helperNodes);
  const modelNames = new Map(parentNodes.flatMap((node) => node.capabilities.gateway.models.filter((model) => model.display_name).map((model) => [model.id, `${model.display_name} · ${providerName(model.provider)}`] as const)));
  const helperChoice: ApiHelperChoice = helperAvailable ? apiHelpers : { kind: "disabled" };
  const helperCap = parseHelperAllowance(helperChoice);
  const perHelperCap = helperChoice.kind === "enabled" ? parseTaskCap(helperChoice.helper) : null;
  const helperProblem = funding !== undefined && funding !== "gateway" ? helperPools.map((pool) => {
    const problem = helperLaunchProblem(helperChoice, apiHelperTargets(pool));
    return problem && pick?.any && !remoteHelpers ? `On ${pool[0]?.name ?? "the task machine"}: ${problem} Choose a specific machine or allow helpers on other machines.` : problem;
  }).find((problem) => problem !== null) ?? null : null;
  const rootPriceProblem = funding === "gateway" && spendChoice.kind === "limited" && parentNodes.some((node) => !node.capabilities.gateway.models.find((model) => model.id === chosenModel?.model)?.price) ? "Pricing is unavailable for this API route. Choose a priced model or explicitly select Unlimited spend; a stopping threshold cannot be enforced without pricing." : null;
  const budgetProblem = helperProblem ?? rootPriceProblem;
  const parsedCap: ParsedCap = funding !== "gateway" ? helperCap : spendChoice.kind === "unlimited" ? { kind: "valid", nanousd: null } : parseTaskCap(budgetValue);
  const project = pick?.node?.node === localNode && pick.workspace === "git-worktree" ? selectedProject : null;
  const projectReady = !native || pick?.workspace !== "git-worktree" || project !== null || projectChoice.kind === "practice";
  const knownProjects = new Map(projectList.map((item) => [item.source, item]));
  if (selectedProject) knownProjects.set(selectedProject.source, selectedProject);
  const recentProjects = [...knownProjects.values()];
  const selectProject = (id: string) => {
    if (id === "choose-folder") return void chooseFolder();
    const choice = savedProjectChoice(recentProjects, id);
    rememberProject(choice);
    if (choice.kind === "project" && localNode) {
      const local = nodes?.find((node) => node.node === localNode);
      if (local) setWant((old) => ({ ...old, machine: local.node, workspace: "git-worktree" }));
    }
  };
  const ready = pick?.node && pick.harness && pick.model && pick.workspace ? { node: pick.node, harness: pick.harness, model: pick.model, workspace: pick.workspace } : null;
  const notReady = pick?.node?.capabilities.harnesses.filter((h) => h.state !== "ready") ?? [];
  const sandboxed = pick?.model?.source !== undefined && pick.model.source !== "gateway";
  const enforceable = sandboxed ? ["none" as const] : pick?.harness ? (FLOORS[pick.harness.id] ?? ["none"]) : [];
  const effectiveFloor: ApprovalFloor = enforceable.includes(floor) ? floor : (enforceable[0] ?? "none");

  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { if (document.querySelector(".picker-options.open")) return; if (!high) nav("/"); } };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [high]);

  const start = async (e: Event) => {
    e.preventDefault();
    if (busy || picking || !ready || !projectReady || parsedCap.kind !== "valid" || budgetProblem !== null || !prompt.trim()) return;
    if (ready.model.source !== "gateway" && !firstUseSeen(ready.model.source)) return setConfirming(true);
    await submit();
  };

  const submit = async () => {
    if (busy || picking || !ready || !projectReady || parsedCap.kind !== "valid" || budgetProblem !== null) return;
    setConfirming(false);
    setBusy(true);
    setError(null);
    let currentProject = project;
    if (project) {
      try { currentProject = await refreshProject(project.id); rememberProject({ kind: "project", project: currentProject }); }
      catch (e) { setBusy(false); setError(e instanceof Error ? e.message : "The project could not be prepared."); return; }
    }
    const r = await api.create({
      client_request_id: clientRequestId,
      prompt: `${prompt}${high && recipe ? `\n\nRecipe guidance\n${recipe.instructions}` : ""}`,
      node: pick!.any ? null : ready.node.node,
      harness: ready.harness.id,
      model: ready.model.model,
      source: sourceOf(ready.model.source),
      effort: pick!.effort,
      repo: repoOf(ready.workspace, ready.node.node, repos ?? [], currentProject?.name),
      approval_floor: effectiveFloor,
      conversation: followUps,
      limits: taskLimits(parsedCap.nanousd, followUps, high ? recipe : undefined),
      ...(ready.model.source !== "gateway" && helperChoice.kind === "enabled" && perHelperCap?.kind === "valid" && perHelperCap.nanousd !== null ? { api_helpers: { kind: "enabled" as const, max_helper_nanousd: perHelperCap.nanousd } } : {}),
      ...(allowOthers ? { nodes: "any" } : {}),
    });
    if (r.ok) {
      writeLast(ready.harness.id, ready.model);
      return nav(high ? `/high/s/${ulidOf(r.value.session)}` : `/s/${ulidOf(r.value.session)}`);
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

  const Container = high ? "section" : "main";
  return (
    <Container class={`new-task-page ${high ? "high-new-task" : ""}`}>
      {!high && <header class="page-header"><span>New task</span><span class="mono muted">Choose where your work runs</span></header>}
      <section class="new-task-column">
      <h1>{high ? "What do you want done?" : "New task"}</h1>
      <p class="new-task-description">{high ? "Say the outcome in your own words. A recipe picks how the helpers work. You hear from them when a decision is yours or the result is ready." : "Describe the outcome. It runs with the harness, model and machine below, and every prompt, tool call and approval is recorded in the session."}</p>
      {native && <section class="project-selection" aria-label="Project for this task">
        <label class="project-selection-heading" for="task-project">Project for this task</label>
        <select id="task-project" class="form-field" aria-label="Project" data-testid="choose-project" disabled={picking} aria-busy={picking} value={projectChoice.kind === "project" ? projectChoice.project.id : projectChoice.kind === "practice" ? "practice" : ""} onChange={(event) => selectProject(event.currentTarget.value)}>
          {projectChoice.kind === "unselected" && <option value="" disabled hidden>{picking ? "Preparing project…" : "Choose a project"}</option>}
          {recentProjects.map((item) => <option key={item.id} value={item.id}>{item.label}{recentProjects.some((other) => other.source !== item.source && other.label === item.label) ? ` · ${item.source}` : ""}</option>)}
          <option value="practice">Practice workspace · no project files</option>
          <option value="choose-folder">Choose another folder…</option>
        </select>
        {picking && <p class="muted small" role="status">Preparing project…</p>}
        {project ? <p class="project-source"><span class="mono">{project.source}</span><span>Work runs on a copy. Your project changes only when you accept its files.</span></p> : projectChoice.kind === "practice" ? <p class="muted small">Practice workspace only. The agent cannot inspect your project files.</p> : <p class="muted small">Choose the folder you want the agent to inspect. A task will not start in a different project automatically.</p>}
      </section>}
      <form class={`task-composer ${high && !showDetails ? "simple-composer" : ""}`} data-testid="new-task-sheet" onSubmit={start} onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void start(e); }}>

        <textarea
          data-testid="prompt"
          class="prompt-input"
          rows={4}
          placeholder="What should the agent do?"
          aria-label="Prompt"
          value={prompt}
          onInput={(e) => setPrompt(e.currentTarget.value)}
        />
        {funding === "gateway" ? <TaskBudget choice={spendChoice} value={budgetValue} onChange={setSpendChoice} preset={high && recipe ? `Recipe default · $${capDollars(defaultCap)}` : `App default · $${capDollars(defaultCap)}`} error={spendChoice.draft !== null && parsedCap.kind === "invalid" ? parsedCap.message : rootPriceProblem} /> : funding !== undefined && <section class="task-budget" aria-label="Plan usage"><div class="task-budget-explanation"><strong>{label(funding, "picker_note")}</strong><p>Your provider manages its usage limits. Token and time limits still apply.</p></div><ManageLink provider={funding} /></section>}
        {funding !== undefined && funding !== "gateway" && <ApiHelperBudget choice={helperChoice} onChange={setApiHelpers} available={helperAvailable} targets={helperTargets} error={helperCap.kind === "invalid" ? helperCap.message : helperProblem} />}
        <div class="composer-bar">{high && <span class="recipe-selection-label">Recipe · {recipe?.title ?? "Complete a task"}</span>}<div class="composer-pickers">
        <div class="chips current-machine" aria-label="Where it runs">
          <span class="chip" data-testid="chip-node">
            <span class={`dot ${pick?.node?.online ? "on" : ""}`} />
            {pick?.node?.name ?? "no node"}
          </span>
          <span class="chip mono">{project?.label ?? "Practice workspace"}</span>
        </div>
        {pick?.node && (
          <>
            <Picker
              testid="pick-harness"
              label="Harness"
              value={pick.harness?.id ?? null}
              options={(pick.any ? [...new Map(nodes!.flatMap((n) => n.capabilities.harnesses).map((h) => [h.id, h])).values()] : pick.node.capabilities.harnesses).map((h) => ({
                value: h.id,
                label: HARNESS_NAMES[h.id] ?? h.id,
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
                <ModelGroups groups={pick.groups} model={pick.model} names={modelNames} onPick={(m) => setWant({ ...want, model: m })} />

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
        {pick?.node && (
          <Picker
            testid="new-task-workspace"
            label="Workspace"
            value={pick.workspace}
            options={pick.workspaces.map((w) => ({ value: w, label: w === "git-worktree" && project ? `${project.label} · worktree` : w === "repo" ? `${WORKSPACE_LABEL[w]} ${repos?.[0]?.repo ?? "app"}@${repos?.[0]?.trunk ?? "main"}` : WORKSPACE_LABEL[w] }))}
            onPick={(v) => setWant({ ...want, workspace: v as WorkspaceProviderId })}
          />
        )}
        {nodes && nodes.length > 0 && (
          <Picker
            testid="new-task-node"
            label="Machine"
            value={pick?.any ? "any" : (pick?.node?.node ?? null)}
            options={[{ value: "any", label: "Any capable machine" }, ...nodes.map((n) => ({ value: n.node, label: n.online ? n.name : `${n.name} (offline)` }))]}
            onPick={(v) => setWant({ ...want, machine: v as NodeId | "any" })}
          />
        )}
        </div>
        <button data-testid="start" class="btn primary composer-run" type="submit" disabled={busy || picking || !ready || !projectReady || parsedCap.kind !== "valid" || budgetProblem !== null || !prompt.trim() || confirming}>{busy ? "Starting…" : project ? `${high ? "Start" : "Run"} in ${project.label}` : native && projectChoice.kind === "practice" ? `${high ? "Start" : "Run"} in practice` : high ? "Start" : "Run"} <kbd>⌘↵</kbd></button>
        </div>
        <details class="task-advanced" open><summary>Task options</summary>
        {pick?.harness && (<Picker
                  testid="pick-floor"
                  label="Approvals for the whole agent tree"
                  value={effectiveFloor}
                  options={(["per_tool", "escalation", "none"] as const).map((f) => ({ value: f, label: sandboxed && f === "none" ? "Within the selected workspace" : FLOOR_LABEL[f], disabled: !enforceable.includes(f) }))}
                  onPick={(v) => setFloor(v as ApprovalFloor)}
                />)}
        <label class="small check">
          <input type="checkbox" data-testid="new-task-follow-ups" checked={followUps} onChange={(e) => setFollowUps(e.currentTarget.checked)} /> Keep it open for follow-ups
        </label>
        {nodes && nodes.length > 1 && (
          <>
            <label class="small check">
              <input type="checkbox" data-testid="new-task-allow-machines" checked={allowOthers} onChange={(e) => setAllowOthers(e.currentTarget.checked)} /> Let agents use my other machines
            </label>
            <p class="muted small" data-testid="new-task-machines-note">If one machine in a task is compromised, it can start agents on the other machines you allow.</p>
          </>
        )}
        {allowOthers && nodes?.some((n) => (n.capabilities.features ?? []).includes("cloudflare_compute")) && (
          <p class="muted small" data-testid="new-task-cloudflare-note">Includes your Cloudflare machines, for helpers when this computer is busy. Cloudflare bills container hours past your plan's included usage.</p>
        )}
        {sandboxed && <p class="muted small sandbox-scope">Project access is limited to the session working copy. Choose a project before starting to work with your files.</p>}
        </details>
        {hint && <p class="muted small task-feedback">{hint}</p>}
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

      </form>
      {high && <button type="button" class="depth-link high-show-details" aria-expanded={showDetails} onClick={() => setShowDetails(!showDetails)}>{showDetails ? "Hide details" : "Show details"} ›</button>}
      {!high && <section class="recipe-section"><h2>Or start from a recipe</h2><p class="muted small">A recipe sets the approach. Open one to describe your task.</p><div class="recipe-grid">{RECIPES.map((r) => <a class="recipe-card" key={r.id} href={`/high?recipe=${r.id}`} onClick={(e) => { e.preventDefault(); nav(`/high?recipe=${r.id}`); }}><strong>{r.title}</strong><span>{r.description}</span></a>)}</div></section>}
      </section>
    </Container>
  );
}
