// The test-only child of rows 14 and 20 (apps/node/examples/m52_probe_child.rs): built with a tag
// so two builds differ, copied out of target/, and signed the way each row needs.
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./harnesses.mjs";

const CARGO_PATH = `/opt/homebrew/opt/rustup/bin:${process.env.HOME}/.cargo/bin:${process.env.PATH}`;
const BUILT = join(ROOT, "target/debug/examples/m52_probe_child");

/** Builds the child with build tag `tag` and copies it to `dest`, which gets a fresh inode. */
export function buildChild(tag, dest) {
  const r = spawnSync("cargo", ["build", "-q", "-p", "alethio-node", "--locked", "--features", "test-fake-upstream", "--example", "m52_probe_child"], { cwd: ROOT, env: { ...process.env, PATH: CARGO_PATH, M52_PROBE_BUILD: tag }, encoding: "utf8", timeout: 1_800_000 });
  if (r.status !== 0) throw new Error(`child build ${tag}: ${(r.stderr ?? "").trim().split("\n").at(-1)}`);
  install(BUILT, dest);
  const said = execFileSync(dest, ["build"], { encoding: "utf8" }).trim();
  if (said !== `build=${tag}`) throw new Error(`child build ${tag} says ${said}`);
  return dest;
}

/** Copies `src` over `dest` as a new file: overwriting a signed binary in place gets it killed. */
export function install(src, dest) {
  rmSync(dest, { force: true });
  copyFileSync(src, dest);
}

/** The first Developer ID Application identity's certificate hash, or null; its name is never kept. */
export function developerIdHash() {
  const r = spawnSync("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8", timeout: 10_000 });
  return (r.stdout ?? "").split("\n").map((l) => l.match(/^\s*\d+\) ([0-9A-F]{40}) "Developer ID Application:/)?.[1]).find(Boolean) ?? null;
}

/**
 * Signs `path` as `kind`: `adhoc` keeps the linker's ad hoc signature (a dev build), `dmg` is
 * apps/desktop/stage.mjs's `codesign --force --sign - --timestamp=none`, `developer_id` signs with
 * `identity` and a fixed identifier, `get_task_allow` is ad hoc with that entitlement.
 */
export function sign(path, kind, { identity = null, dir } = {}) {
  const how = {
    adhoc: () => null,
    dmg: () => ["--force", "--sign", "-", "--timestamp=none", path],
    developer_id: () => ["--force", "--sign", identity, "--timestamp=none", "--identifier", "dev.alethio.m52-probe-child", path],
    get_task_allow: () => {
      writeFileSync(join(dir, "gta.plist"), '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>com.apple.security.get-task-allow</key><true/></dict></plist>\n');
      return ["--force", "--sign", "-", "--timestamp=none", "--entitlements", join(dir, "gta.plist"), path];
    },
  }[kind];
  if (!how) throw new Error(`unknown signing kind ${kind}`);
  const args = how();
  if (!args) return "linker_signed";
  const r = spawnSync("/usr/bin/codesign", args, { encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" });
  if (r.error?.code === "ETIMEDOUT") return "timeout";
  return r.status === 0 ? "signed" : `failed ${(r.stderr ?? "").trim().split("\n").at(-1)?.slice(0, 80)}`;
}

/** The signature's CDHash and flags, which say whether two builds are distinct code. */
export function signature(path) {
  const out = spawnSync("/usr/bin/codesign", ["-dvvv", path], { encoding: "utf8" }).stderr ?? "";
  return { cdhash: out.match(/^CDHash=(\S+)/m)?.[1] ?? null, flags: out.match(/flags=0x[0-9a-f]+\(([^)]*)\)/)?.[1] ?? null };
}
