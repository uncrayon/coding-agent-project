// P0-A row 20 (consent 2026-11-10): after an update, does the node test binary read without a
// prompt the Keychain item its previous build made? Per signing kind, build A makes a throwaway
// keychain file and one item in it with a random non-credential value, build B replaces build A at
// the same path and reads the item back, and build A deletes the item and the keychain. No other
// keychain or item is touched. The reader disables user interaction, so a prompt shows as
// `read=interaction_not_allowed` or `read=auth_failed` rather than as a dialog, after an unlock
// with the keychain's own password succeeded; each call also has a 10 s timeout.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildChild, developerIdHash, install, sign, signature } from "./child.mjs";

const SECURITY = "/usr/bin/security";
const SERVICE = "dev.alethio.m52-probe.row20";

/** One kind's outcome: the cross-build read, trusted only when the writer's own read worked. */
export function kindOutcome({ self, cross }) {
  if (self !== "read=match") return `inconclusive self_read ${self}`;
  return { "read=match": "no_prompt", "read=interaction_not_allowed": "prompt", "read=auth_failed": "prompt", timeout: "prompt" }[cross] ?? `inconclusive ${cross}`;
}

const keychain = (bin, verb, path, input) => {
  const r = spawnSync(bin, ["keychain", verb, path], { input, encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" });
  return r.error?.code === "ETIMEDOUT" ? "timeout" : (r.stdout ?? "").trim() || `exit ${r.status}`;
};

/** keychain-probe.py on the throwaway keychain: attributes only, so it reads no secret and asks nothing. */
const present = (kc) => {
  const r = spawnSync("python3", ["-I", join(import.meta.dirname, "../keychain-probe.py"), "--service", SERVICE, "--keychain", kc], { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" });
  return r.error?.code === "ETIMEDOUT" ? "timeout" : ({ 0: "found", 1: "not_found" }[r.status] ?? `error ${r.status}`);
};

const searchList = () => spawnSync(SECURITY, ["list-keychains", "-d", "user"], { encoding: "utf8", timeout: 10_000 }).stdout ?? "";

function oneKind(kind, dir, { writer, reader, identity }) {
  mkdirSync(dir);
  const bin = join(dir, "m52_probe_child");
  const kc = join(dir, "row20.keychain");
  const input = `${randomBytes(16).toString("hex")}\n${randomBytes(16).toString("hex")}\n`;
  const put = (src) => (install(src, bin), sign(bin, kind, { identity }));
  const r = { sign_writer: put(writer) };
  if (!["signed", "linker_signed"].includes(r.sign_writer)) return { outcome: `not_run sign_${r.sign_writer.split(" ")[0]}`, ...r };
  const a = signature(bin);
  r.flags = a.flags;
  const list = searchList();
  r.create = keychain(bin, "create", kc, input);
  r.search_list_changed = searchList() === list ? "no" : "yes";
  r.write = keychain(bin, "write", kc, input);
  r.attributes_after_write = present(kc);
  r.self = keychain(bin, "read", kc, input);
  r.sign_reader = put(reader);
  r.distinct_builds = signature(bin).cdhash !== a.cdhash ? "yes" : "no";
  r.cross = keychain(bin, "read", kc, input);
  put(writer);
  r.delete = keychain(bin, "delete", kc, input);
  r.attributes_after_delete = present(kc);
  const del = spawnSync(SECURITY, ["delete-keychain", kc], { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" });
  r.keychain_deleted = del.status === 0 && !existsSync(kc) ? "yes" : `no rc=${del.status}`;
  return { outcome: r.distinct_builds === "yes" ? kindOutcome(r) : "inconclusive same_build", ...r };
}

export function row20() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "m52-row20-"));
  const before = searchList();
  const per = {};
  try {
    const builds = { writer: buildChild("row20-a", join(dir, "writer")), reader: buildChild("row20-b", join(dir, "reader")), identity: developerIdHash() };
    for (const kind of ["adhoc", "dmg", ...(builds.identity ? ["developer_id"] : [])]) per[kind] = oneKind(kind, join(dir, kind), builds);
  } finally {
    const restored = searchList() === before ? "unchanged" : spawnSync(SECURITY, ["list-keychains", "-d", "user", "-s", ...[...before.matchAll(/"([^"]+)"/g)].map((m) => m[1])], { timeout: 10_000 }).status === 0 ? "restored" : "restore_failed";
    rmSync(dir, { recursive: true, force: true });
    per.search_list = restored;
    per.temp_dir_gone = existsSync(dir) ? "no" : "yes";
  }
  const kinds = Object.entries(per).filter(([, v]) => typeof v === "object");
  return { outcome: kinds.map(([k, v]) => `${k}=${v.outcome.replaceAll(" ", "_")}`).join(" "), developer_id: kinds.some(([k]) => k === "developer_id") ? "present" : "absent", per };
}
