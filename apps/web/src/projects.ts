import type { SessionView } from "@alethio/protocol";
import { useEffect, useState } from "preact/hooks";
import { transport } from "./transport.ts";

export interface Project {
  id: string;
  name: string;
  label: string;
  source: string;
  base: string;
  status: string;
  source_branch?: string | null;
}
export interface Projects { workspaces: Project[]; node: string | null }
export type ProjectChoice = { kind: "unselected" } | { kind: "practice" } | { kind: "project"; project: Project };
export interface ProjectContext { project: Project; working_copy: string; working_branch: string | null }
export type ProjectContextState = { kind: "loading" } | { kind: "available"; context: ProjectContext } | { kind: "unavailable" };

export function useSessionProjectContext(session: string, state: SessionView["state"]): ProjectContextState {
  const [record, setRecord] = useState<{ session: string; value: ProjectContextState }>({ session, value: { kind: "loading" } });
  const current: ProjectContextState = record.session === session ? record.value : { kind: "loading" };
  const native = transport() === "desktop";
  useEffect(() => {
    if (!native || (record.session === session && record.value.kind === "available")) return;
    let live = true;
    void projectContext(session).then((context) => { if (live) setRecord({ session, value: { kind: "available", context } }); }).catch(() => { if (live) setRecord({ session, value: { kind: "unavailable" } }); });
    return () => { live = false; };
  }, [session, state, native]);
  return native ? current : { kind: "unavailable" };
}

export function savedProjectChoice(workspaces: Project[], id: string | null): ProjectChoice {
  if (id === "practice") return { kind: "practice" };
  const selected = workspaces.find((workspace) => workspace.id === id);
  return selected ? { kind: "project", project: selected } : { kind: "unselected" };
}

function project(value: unknown): value is Project {
  return typeof value === "object" && value !== null && "id" in value && typeof value.id === "string" && "name" in value && typeof value.name === "string" && /^[a-z0-9-]{1,64}$/.test(value.name) && "label" in value && typeof value.label === "string" && "source" in value && typeof value.source === "string" && "base" in value && typeof value.base === "string" && "status" in value && typeof value.status === "string" && (!("source_branch" in value) || value.source_branch === null || typeof value.source_branch === "string");
}

async function request(path: string, method = "GET", body?: object): Promise<unknown> {
  const response = await fetch(path, { method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
  const value: unknown = await response.json();
  if (!response.ok) throw new Error(typeof value === "object" && value !== null && "reason" in value && typeof value.reason === "string" ? value.reason : "Could not open this project.");
  return value;
}

export async function refreshProject(id: string): Promise<Project> {
  const value = await request("/desktop/workspaces/refresh", "POST", { id });
  if (!project(value)) throw new Error("The project snapshot could not be read.");
  return value;
}

export async function projectContext(session: string): Promise<ProjectContext> {
  const value = await request(`/desktop/workspaces/context?session=${encodeURIComponent(session)}`);
  if (typeof value !== "object" || value === null || !("project" in value) || !project(value.project) || !("working_copy" in value) || typeof value.working_copy !== "string") throw new Error("The task's project could not be read.");
  const workingBranch = "working_branch" in value ? value.working_branch : null;
  if (!(workingBranch === null || typeof workingBranch === "string")) throw new Error("The task's working copy branch could not be read.");
  return { project: value.project, working_copy: value.working_copy, working_branch: workingBranch };
}

export async function projects(): Promise<Projects> {
  const value = await request("/desktop/workspaces");
  if (typeof value !== "object" || value === null || !("workspaces" in value) || !Array.isArray(value.workspaces) || !value.workspaces.every(project) || !("node" in value) || !(value.node === null || typeof value.node === "string")) throw new Error("The project list could not be read.");
  return { workspaces: value.workspaces, node: value.node };
}

export async function pickProject(): Promise<{ workspace: Project; node: string | null } | null> {
  const value = await request("/desktop/workspaces/pick", "POST");
  if (typeof value !== "object" || value === null || !("cancelled" in value)) throw new Error("The project selection could not be read.");
  if (value.cancelled === true) return null;
  if (!("workspace" in value) || !project(value.workspace) || !("node" in value) || !(value.node === null || typeof value.node === "string")) throw new Error("The selected project could not be read.");
  return { workspace: value.workspace, node: value.node };
}
