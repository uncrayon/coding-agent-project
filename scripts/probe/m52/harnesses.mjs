// The three OpenAI harnesses of M5.2 launched as the node launches them (apps/node/src/launch.rs),
// pointed at a fake Responses base URL with a fake token the probe made itself, and driven over ACP.
// HOME is a throwaway dir, so no harness reads the user's own config or login.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Rpc, killGroup, spawnGroup } from "./acp.mjs";

export const ROOT = join(import.meta.dirname, "../../..");
const H = join(ROOT, "apps/node/harness");
export const BIN = {
  codexAcp: join(H, "codex/node_modules/@agentclientprotocol/codex-acp/dist/index.js"),
  codex: join(ROOT, "node_modules/.pnpm/@openai+codex@0.165.0-darwin-arm64/node_modules/@openai/codex/vendor/aarch64-apple-darwin/bin/codex"),
  piAcp: join(H, "pi/node_modules/pi-acp/dist/index.js"),
  pi: join(H, "pi/node_modules/.bin/pi"),
  dsh: join(H, "dsh/node_modules/@deepseek-ai/dsh/lib/bin.js"),
};
export const HARNESSES = ["codex", "pi", "dsh"];
export const DSH_PROVIDER = "alethio-chatgpt";

const write = (p, s) => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, s);
};

export const fakeToken = () => `alethio-probe-${randomBytes(16).toString("hex")}`;

export function shimDir(dir) {
  const shim = join(dir, "shim");
  const marker = join(dir, "browser-opened.log");
  mkdirSync(shim, { recursive: true });
  for (const n of ["open", "xdg-open", "browser"]) writeFileSync(join(shim, n), `#!/bin/sh\necho "${n}" >> "${marker}"\n`, { mode: 0o755 });
  return { shim, marker };
}

export function codexToml({ model, baseUrl, sandbox = "workspace-write", approval = "on-request", extra = [] }) {
  return [
    `model = "${model}"`,
    `model_provider = "alethio"`,
    `model_reasoning_effort = "low"`,
    `approval_policy = "${approval}"`,
    `sandbox_mode = "${sandbox}"`,
    ...extra,
    ``,
    `[model_providers.alethio]`,
    `name = "alethio"`,
    `base_url = "${baseUrl}"`,
    `env_key = "ALETHIO_GATEWAY_TOKEN"`,
    `wire_api = "responses"`,
    `supports_websockets = false`,
    `requires_openai_auth = false`,
    ``,
    `[features]`,
    `shell_snapshot = false`,
    ``,
  ].join("\n");
}

export function dshPatch({ model, baseUrl }) {
  return [
    `- id: llm-pi-ai`,
    `  config:`,
    `    providers:`,
    `      ${DSH_PROVIDER}:`,
    `        apiKeyEnv: ALETHIO_GATEWAY_TOKEN`,
    `        api: openai-responses`,
    `        baseURL: ${baseUrl}`,
    `        models:`,
    `          - id: ${model}`,
    ``,
  ].join("\n");
}

/** Launch spec for one harness; `opts.dshPatchAt` is row 11's "a" or "b". */
export function launchSpec(harness, { home, model, baseUrl, token, shim, dshPatchAt = "a", codexExtra = [], codexSandboxed = false }) {
  const env = {
    PATH: `${shim}:${process.env.PATH}`,
    LANG: process.env.LANG ?? "en_US.UTF-8",
    HOME: home,
    TMPDIR: join(home, "tmp"),
    BROWSER: join(shim, "browser"),
    NO_PROXY: "127.0.0.1,localhost",
  };
  mkdirSync(env.TMPDIR, { recursive: true });
  if (harness === "codex") {
    const codexHome = join(home, ".codex");
    const mode = codexSandboxed ? { id: "agent-full-access", approval: "never", sandbox: "danger-full-access" } : { id: "workspace-write", approval: "on-request", sandbox: "workspace-write" };
    write(join(codexHome, "config.toml"), codexToml({ model, baseUrl, extra: codexExtra, sandbox: mode.sandbox, approval: mode.approval }));
    return { cmd: process.execPath, args: [BIN.codexAcp], env: { ...env, CODEX_HOME: codexHome, ALETHIO_GATEWAY_TOKEN: token, NO_BROWSER: "1", INITIAL_AGENT_MODE: mode.id }, config: {} };
  }
  if (harness === "pi") {
    const agent = join(home, ".pi/agent");
    const models = { providers: { alethio: { baseUrl, api: "openai-responses", apiKey: "$ALETHIO_GATEWAY_TOKEN", models: [{ id: model, name: model, reasoning: true, contextWindow: 128000, maxTokens: 8192 }] } } };
    write(join(agent, "models.json"), `${JSON.stringify(models, null, 2)}\n`);
    write(join(agent, "settings.json"), `${JSON.stringify({ defaultProvider: "alethio", defaultModel: model, quietStartup: true }, null, 2)}\n`);
    return { cmd: process.execPath, args: [BIN.piAcp], env: { ...env, PI_ACP_PI_COMMAND: BIN.pi, ALETHIO_GATEWAY_TOKEN: token }, config: {} };
  }
  if (harness === "dsh") {
    const dshHome = join(home, ".dsh");
    const at = dshPatchAt === "a" ? join(home, ".dsh/cordis.patch.yml") : join(dshHome, "profiles/acp/cordis.patch.yml");
    write(at, dshPatch({ model, baseUrl }));
    return {
      cmd: process.execPath,
      args: [BIN.dsh, "--profile", "acp"],
      env: { ...env, DSH_HOME: dshHome, DSH_AGENTS_HOME: join(home, ".agents"), DSH_TELEMETRY_DISABLED: "1", ALETHIO_GATEWAY_TOKEN: token },
      config: { model: JSON.stringify([DSH_PROVIDER, model]), reasoning_effort: "low" },
      patchPath: at,
    };
  }
  throw new Error(`unknown harness ${harness}`);
}

/**
 * One ACP session through `turns` prompts. Returns names, stop reasons, short error texts and
 * counts; never a prompt or reply body. `turnTimeoutMs` bounds each turn, after which the turn
 * is cancelled and recorded as `timeout`.
 */
export async function runSession(harness, { dir, model, baseUrl, turns, turnTimeoutMs = 120_000, dshPatchAt, codexExtra, codexSandboxed, gapMs = 0, home = join(dir, "home"), repo = join(dir, "repo"), wrap = null, env = {} }) {
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
  if (!existsSync(join(repo, "README.md"))) writeFileSync(join(repo, "README.md"), "probe repo\n");
  const { shim, marker } = shimDir(dir);
  const token = fakeToken();
  const spec = launchSpec(harness, { home, model, baseUrl, token, shim, dshPatchAt, codexExtra, codexSandboxed });
  const [cmd, args] = wrap ? wrap(spec.cmd, spec.args) : [spec.cmd, spec.args];
  const child = spawnGroup(cmd, args, { env: { ...spec.env, ...env }, cwd: repo, stderrLog: join(dir, "stderr.log") });
  const rpc = new Rpc(child, join(dir, "wire.jsonl"));
  const out = { harness, model, turns: [], approvals: 0, authenticate: 0 };
  let text = [];
  let toolCalls = 0;
  let kinds = new Set();
  rpc.listeners.push((m) => {
    if (m.method === "authenticate") out.authenticate++;
    if (m.method !== "session/update") return;
    const u = m.params?.update ?? {};
    if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") text.push(u.content.text);
    if (u.sessionUpdate === "tool_call") toolCalls++;
    if (u.sessionUpdate) kinds.add(u.sessionUpdate);
  });
  rpc.handlers["session/request_permission"] = async (p) => {
    out.approvals++;
    const o = p.options ?? [];
    const pick = o.find((x) => x.kind === "allow_once") ?? o.find((x) => x.kind?.startsWith("allow")) ?? o[0];
    return { outcome: { outcome: "selected", optionId: pick?.optionId } };
  };
  try {
    const init = await rpc.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "alethio-m52-probe", version: "0.0.0" } }, 60_000);
    out.agent = init.agentInfo ? `${init.agentInfo.name}@${init.agentInfo.version}` : null;
    out.auth_methods = (init.authMethods ?? []).map((a) => a.id);
    const sess = await rpc.request("session/new", { cwd: repo, mcpServers: [] }, 90_000);
    const sid = sess.sessionId;
    out.config_options = (sess.configOptions ?? []).map((c) => ({ id: c.id, current: c.currentValue, values: (c.options ?? []).flatMap((g) => (g.options ? g.options : [g])).map((v) => v.value).slice(0, 20) }));
    out.models_field = sess.models ? { current: sess.models.currentModelId, available: (sess.models.availableModels ?? []).map((m) => m.modelId) } : null;
    out.config_set = {};
    for (const [cid, value] of Object.entries(spec.config)) {
      try {
        await rpc.request("session/set_config_option", { sessionId: sid, configId: cid, value }, 30_000);
        out.config_set[cid] = "ok";
      } catch (e) {
        out.config_set[cid] = `error: ${e.message.slice(0, 200)}`;
      }
    }
    for (const prompt of turns) {
      text = [];
      toolCalls = 0;
      kinds = new Set();
      const t0 = Date.now();
      const turn = { started: t0 };
      try {
        const res = await rpc.request("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: prompt }] }, turnTimeoutMs);
        turn.stop = res?.stopReason ?? null;
      } catch (e) {
        if (e.message.endsWith("timed out")) {
          turn.stop = "timeout";
          rpc.notify("session/cancel", { sessionId: sid });
          await new Promise((r) => setTimeout(r, 1500));
        } else {
          turn.stop = "error";
          turn.error = e.message.slice(0, 300);
          turn.error_code = e.rpc?.code ?? null;
        }
      }
      turn.ms = Date.now() - t0;
      turn.ended = Date.now();
      turn.tool_calls = toolCalls;
      turn.update_kinds = [...kinds].sort();
      turn.text_tail = text.join("").slice(-300);
      out.turns.push(turn);
      if (gapMs) await new Promise((r) => setTimeout(r, gapMs));
    }
  } catch (e) {
    out.error = e.message.slice(0, 300);
  } finally {
    out.stderr_tail = child.stderrTail.replaceAll(token, "<fake-token>").slice(-1500);
    out.browser_opened = existsSync(marker);
    killGroup(child);
    await Promise.race([child.exited, new Promise((r) => setTimeout(r, 3000))]);
  }
  return out;
}
