import type { ToolCallState } from "@alethio/protocol";

const READ_TOOLS: Record<string, { title: string; purpose: string }> = {
  mcp__alethio__board__list: { title: "List task board", purpose: "Read this task's shared board. This does not change project files." },
  mcp__alethio__agents__status: { title: "Check helper status", purpose: "Read the status of this agent's helpers. This does not change project files." },
};

export function toolPresentation(tool: ToolCallState | undefined) {
  const description = tool?.title ? READ_TOOLS[tool.title] : undefined;
  const input = tool?.raw_input;
  const empty = typeof input === "object" && input !== null && !Array.isArray(input) && Object.keys(input).length === 0;
  return {
    title: description?.title ?? tool?.title ?? "Permission requested",
    purpose: description?.purpose ?? null,
    inputDescription: description && empty ? "No arguments required." : null,
  };
}
