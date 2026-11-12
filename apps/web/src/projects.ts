export interface Project {
  id: string;
  name: string;
  label: string;
  source: string;
  base: string;
  status: string;
}
export interface Projects { workspaces: Project[]; node: string | null }

function project(value: unknown): value is Project {
  return typeof value === "object" && value !== null && "id" in value && typeof value.id === "string" && "name" in value && typeof value.name === "string" && /^[a-z0-9-]{1,64}$/.test(value.name) && "label" in value && typeof value.label === "string" && "source" in value && typeof value.source === "string" && "base" in value && typeof value.base === "string" && "status" in value && typeof value.status === "string";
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
