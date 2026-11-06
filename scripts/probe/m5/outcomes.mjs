// The P0 rows of docs/M5-PLAN.md §5, judged from the probe's results: each row prints its PROBE_M5
// line and says whether the observed value is one of the plan's allowed outcomes (`stop` when not).
const ok = (v) => typeof v === "string" && v.startsWith("ok:");
const refused = (v) => v === "absent" || (typeof v === "string" && v.startsWith("err:"));

export function evaluate(R, turns) {
  const lines = [];
  const rows = [];
  const row = (n, fact, value, allowed) => rows.push({ n, fact, value, ok: allowed, stop: !allowed });

  const t = R.tauri ?? {};
  lines.push(`PROBE_M5 tauri_build=${t.build ?? "fail"} deb=${t.deb ?? "fail"} conf_merge=${t.conf_merge ?? "none"}`);
  row(1, "Tauri 2.12.5 build, .deb, config merge", `cold ${Math.round((t.cold_ms ?? 0) / 1000)} s, target ${t.target_gb} GB, .deb ${t.deb_mb} MB (Package ${t.deb_package}); TAURI_CONFIG env: binary ${/merged/.test(t.env_merge?.hello ?? "") ? "merged" : "not merged"}, .deb Package ${t.env_merge?.deb_package}; --config file: binary ${/merged/.test(t.file_merge?.hello ?? "") ? "merged" : "not merged"}, .deb Package ${t.file_merge?.deb_package}`, t.build === "ok" && t.deb === "ok" && ["env", "file"].includes(t.conf_merge));

  const w = R.webview ?? {};
  lines.push(`PROBE_M5 webkit_xvfb=${w.webkit_xvfb ?? "fail"} env=${(w.webkit_env ?? []).join(",") || "none"}`);
  row(2, "WebKitGTK under Xvfb with tauri-driver", w.render ? `${w.render.rendered ? "rendered" : "not rendered"}; text ${JSON.stringify(w.render.text)}, script ${w.render.script}, screenshot ${w.render.screenshot?.bytes} bytes with ${w.render.screenshot?.distinct} distinct values, windows ${JSON.stringify(w.render.windows)}` : `error ${w.error ?? ""}`.slice(0, 300), w.webkit_xvfb === "ok");

  const c = w.cookie ?? {};
  const kept = (side, name) => new RegExp(`${name}=yes`).test(side?.second?.before ?? "");
  const host = kept(c.ip, "sec") ? "127.0.0.1" : kept(c.localhost, "sec") ? "localhost" : "none";
  const plainOn = [kept(c.ip, "plain") && "127.0.0.1", kept(c.localhost, "plain") && "localhost"].filter(Boolean);
  const store = (c.stores ?? []).map((s) => s.path)[0] ?? "none";
  lines.push(`PROBE_M5 cookie host=${host} store=${store} secure_cookie=${host === "none" ? "dropped" : "kept"} plain_cookie=${plainOn.length ? `kept(${plainOn.join(",")})` : "dropped"}`);
  row(3, "Secure HttpOnly SameSite=Strict cookie on http loopback", `Secure cookie: 127.0.0.1 after claim ${c.ip?.first?.after}, after relaunch ${c.ip?.second?.before}; localhost after claim ${c.localhost?.first?.after}, after relaunch ${c.localhost?.second?.before} (sec = Secure; HttpOnly; SameSite=Strict, plain = the same without Secure); store ${(c.stores ?? []).map((s) => `${s.path} (${s.format}): ${JSON.stringify(s.rows)}`).join("; ")}`, host !== "none");
  const d = w.dirs ?? {};
  const outside = (d.tmp_owned ?? []).filter((p) => !/^\/tmp\/(\.X11-unix|\.X\d+-lock|\.ICE-unix)/.test(p));
  lines.push(`PROBE_M5 webview_dirs=${(d.allowed ?? []).join(",") || "none"}${d.outside_allowed?.length ? ` other=${d.outside_allowed.length}` : ""}`);
  row(4, "files the webview writes", `${d.count} new files under $HOME, top-level ${JSON.stringify(d.top)}; outside the allowed set ${JSON.stringify(d.outside_allowed)}; outside $HOME owned by the user ${JSON.stringify(d.tmp_owned)}`, Boolean(d.allowed) && outside.length === 0);

  const i = w.ipc ?? {};
  const n = i.normal ?? {};
  const g = i.guard_only ?? {};
  const ctl = i.control ?? {};
  const state = (v) => (refused(v) ? "refused" : ok(v) ? "ALLOWED" : `unknown(${v})`);
  const guardOnly = ["remote", "uncapable", "navigated"].every((k) => refused(g[k])) ? "refused" : "ALLOWED";
  lines.push(`PROBE_M5 ipc remote=${state(n.remote)} uncapable=${state(n.uncapable)} navigated=${state(n.navigated)} guard_only=${guardOnly}`);
  const ipcOk = ok(n.local) && refused(n.remote) && refused(n.uncapable) && refused(n.navigated) && ok(g.local) && guardOnly === "refused";
  row(5, "IPC isolation (app manifest, capability, guard)", `capable local ${n.local}; remote ${n.remote}; uncapable ${n.uncapable}; navigated ${n.navigated}; widened+guard: local ${g.local}, remote ${g.remote}, uncapable ${g.uncapable}, navigated ${g.navigated}; widened, no guard (control): remote ${ctl.remote}, uncapable ${ctl.uncapable}, navigated ${ctl.navigated}; __TAURI_INTERNALS__ in the remote window: ${w.ipc_remote_internals}`, ipcOk);

  const cl = R.claude ?? {};
  const fetchedOk = cl.with_exec?.initialize?.ok && cl.with_exec?.session_new?.ok && cl.with_exec?.prompt?.ok;
  lines.push(`PROBE_M5 claude_fetched_sdk=${fetchedOk ? "ok" : "fail"} session_new_spawns_cli=${cl.session_new_spawns_cli ?? "unknown"} floor=${cl.floor ?? "unknown"} unset_exec=${cl.unset_result ?? "unknown"}`);
  row(6, "Claude Code from the fetched SDK", `SDK ${cl.sdk_version} fetched (${cl.fetched?.bytes} bytes, ${cl.fetched?.integrity?.slice(0, 20)}…) into ${cl.strip?.sdk_dir}; removed ${JSON.stringify(cl.strip?.removed)}; leftovers ${JSON.stringify(cl.strip?.leftovers)}; licence hits before fetch ${JSON.stringify(cl.strip?.licence_hits)}; base tree ${cl.base_mb} MB; turn: ${cl.with_exec?.prompt?.ok ? `${cl.with_exec.prompt.stop} "${cl.with_exec.prompt.text}"` : cl.with_exec?.prompt?.error}; claude processes during session/new ${cl.with_exec?.cli_during_session_new}; floor ${cl.floor} (manifest.json) ceiling ${cl.ceiling}; installed ${cl.cli_version}; unset: ${cl.unset_error}`, Boolean(fetchedOk) && cl.unset_result === "fails" && cl.unset_names_executable);

  const ro = R.readonly ?? {};
  const roState = (h) => (ro.trees?.[h]?.initialize?.ok && ro.trees?.[h]?.session_new?.ok ? "ok" : "fail");
  lines.push(`PROBE_M5 readonly_trees codex=${roState("codex")} pi=${roState("pi")} dsh=${roState("dsh")} claude-code=${roState("claude-code")}`);
  row(7, "read-only trees as alethio-e2e", `${Object.entries(ro.trees ?? {}).map(([h, v]) => `${h}: init ${v.initialize?.ok ? `${v.initialize.ms} ms` : v.initialize?.error}, session/new ${v.session_new?.ok ? `${v.session_new.ms} ms` : v.session_new?.error}`).join("; ")}; writes into a writable copy: ${JSON.stringify(ro.writable_copy_writes)}`, ["codex", "pi", "dsh", "claude-code"].every((h) => roState(h) === "ok"));

  const e = R.egress ?? {};
  lines.push(`PROBE_M5 egress deepseek=${e.deepseek ?? "fail"} registry=${e.registry ?? "fail"} openrouter_key=${e.openrouter_key ?? "absent"}`);
  row(8, "egress as alethio-e2e", `DeepSeek ${e.deepseek}, npm registry ${e.registry}, nodejs.org ${e.nodejs_org}, OPENROUTER_API_KEY ${e.openrouter_key}`, e.deepseek === "200" && e.registry === "200");

  const cs = R.cold ?? {};
  const coldList = cs.cold ? Object.entries(cs.cold.each).map(([h, ms]) => `${h}:${ms}`).join(",") : "not_allowed";
  lines.push(`PROBE_M5 cold_start=${coldList} first_timeout_ms=${cs.first_timeout_ms ?? 30000}`);
  row(9, "cold start", `drop_caches ${cs.drop_caches}; ${cs.cold ? `cold ${JSON.stringify(cs.cold.each)} (wall ${cs.cold.wall_ms} ms); ` : ""}warm, all four at once: ${JSON.stringify(cs.warm?.each)} (wall ${cs.warm?.wall_ms} ms)`, true);

  const z = R.zigbuild ?? {};
  lines.push(`PROBE_M5 zigbuild=${z.zigbuild ?? "fail"}`);
  row(10, "cargo zigbuild of alethio-node for macOS", Object.entries(z.targets ?? {}).map(([tg, r]) => `${tg}: ${r.linked ? `linked in ${Math.round(r.ms / 1000)} s (${r.file})` : `no link (${r.link_error ?? r.errors?.join(" ")}); check ${r.check?.code === 0 ? "ok" : r.check?.errors?.join(" ")}`}`).join("; ") || z.error, ["link", "check"].includes(z.zigbuild));

  const mc = R.maccheck ?? {};
  lines.push(`PROBE_M5 desktop_mac_check=${mc.result === "fail" || !mc.result ? "fail" : "ok"}${mc.result === "ok-zigbuild" ? " via=cargo-zigbuild" : ""}`);
  row(11, "cargo check of the desktop crate for aarch64-apple-darwin", `plain cargo check: ${mc.plain?.code === 0 ? "ok" : mc.plain?.error?.split("\n")[0]}; cargo-zigbuild check: ${mc.zigbuild ? (mc.zigbuild.code === 0 ? `ok in ${Math.round(mc.zigbuild.ms / 1000)} s` : mc.zigbuild.error?.split("\n")[0]) : "not needed"}`, true);

  const sa = R.safearea ?? {};
  lines.push(`PROBE_M5 safe_area_cdp=${sa.safe_area_cdp ?? "no"}`);
  row(12, "CDP Emulation.setSafeAreaInsetsOverride", `Chromium ${sa.version}: ${sa.error ?? `padding ${JSON.stringify(sa.padding)}`}`, true);

  const l = R.lan ?? {};
  lines.push(`PROBE_M5 lan_socket=${l.lan_socket ?? "fail"}`);
  row(13, "workerd LAN socket", `${l.address}: curl /healthz ${l.curl_healthz}, /api/me ${l.me_on_lan}, Chromium ${JSON.stringify(l.chromium)}`, l.lan_socket === "ok");

  const disk = R.disk ?? {};
  lines.push(`PROBE_M5 disk free_gb=${disk.after?.free_gb ?? "?"}`);
  row(14, "disk", `before P0 ${disk.before?.free_gb} GB free (target ${disk.before?.target_gb} GB); after cleanup ${disk.after?.free_gb} GB (target ${disk.after?.target_gb} GB); cleanup freed ${R.cleanup?.freed_gb} GB`, (disk.after?.free_gb ?? 0) >= 9);

  const lp = R.libproc ?? {};
  lines.push(`PROBE_M5 libproc_api=${lp.libproc_api ?? "fail"}`);
  row(15, "libproc 0.14.11 and nix kqueue API", `plain check for aarch64-apple-darwin: ${lp.plain?.code === 0 ? "ok" : lp.plain?.error}; with the crate's docs.rs bindings: ${lp.docsrs_bindings?.code === 0 ? "ok" : lp.docsrs_bindings?.error}; names: ${(lp.names ?? []).join("; ")}`, lp.docsrs_bindings?.code === 0);

  const wn = R.windows ?? {};
  lines.push(`PROBE_M5 windows_check=${wn.result === "fail" || !wn.result ? "fail" : "ok"}${wn.result === "ok-zigbuild" ? " via=cargo-zigbuild" : ""}`);
  row(16, "cargo check of the desktop crate for x86_64-pc-windows-gnu", `plain: ${wn.plain?.code === 0 ? "ok" : wn.plain?.error?.split("\n")[0]}; cargo-zigbuild: ${wn.zigbuild ? (wn.zigbuild.code === 0 ? "ok" : wn.zigbuild.error?.split("\n")[0]) : "not needed"}`, true);

  const spent = Object.values(R).reduce((s, r) => s + (r?.turns_spent ?? 0), 0);
  const calls = Object.values(R).reduce((s, r) => s + (r?.model_calls?.length ?? 0), 0);
  lines.push(`TURNS deepseek-flash turns across P0 parts: ${spent} of 4 (${calls} model calls); OpenRouter calls: 0`);
  void turns;
  return { lines, rows };
}

export function macRows(M) {
  const lines = [];
  const rows = [];
  const row = (n, fact, value, allowed) => rows.push({ n, fact, value, ok: allowed, stop: !allowed });
  if (!M.runner) {
    lines.push("PROBE_M5_MAC arm64 missing (no macOS results downloaded)");
    rows.push({ n: "M1", fact: "macOS runner", value: "no results", ok: false, stop: true });
    return { lines, rows };
  }
  const d = M.dmg ?? {};
  const billed = (M.ledger ?? []).reduce((s, l) => s + Number(l[2] ?? 0), 0);
  const fw = /State = (\d)/.exec(M.runner.firewall ?? "")?.[1] === "0" ? "disabled" : M.runner.firewall ? "enabled" : "unknown";
  lines.push(`PROBE_M5_MAC arm64 runner=ok peer_rust=${M.peer?.rust} peer_node=${M.peer?.node} kqueue=${M.kqueue?.result} workerd=${M.workerd?.result} harnesses=${(M.harnesses?.ok ?? []).join(",")} dmg=${d.signature ?? d.build} launch=${d.launch ?? "none"} page_loaded=${d.page_loaded ?? "no"} quarantine=${d.quarantine?.behavior ?? "unknown"} firewall=${fw} billed=${billed}`);
  for (const l of M.ledger ?? []) lines.push(`CI_RUN id=${l[0]} sha=${l[1].slice(0, 12)} billed=${l[2]} (${l[3]}) conclusion=${l[4]}`);
  row("M1", "macos-15 runner, gh through the proxy, timing endpoint", `${M.runner.sw_vers?.replace(/\s+/g, " ")}, ${M.runner.cpus} CPUs, session ${M.runner.session}, Xcode ${M.runner.xcode}; timing endpoint answers 0 ms per job, so ci-mac.sh bills job wall time (${(M.ledger ?? []).map((l) => `${l[0]}: ${l[2]} min`).join(", ")})`, M.runner.platform === "darwin");
  row("M2", "peer binding with libproc", `${(M.peer?.lines ?? []).join("; ")}; libproc build ${M.peer?.build}, CLT SDK libproc.h ${M.peer?.clt_sdk}`, M.peer?.rust === "found" && M.peer?.node === "found");
  row("M3", "kqueue NOTE_EXIT on a non-child", `${M.kqueue?.line}`, M.kqueue?.result === "fires");
  row("M4", "darwin workerd localDisk persistence", `${M.workerd?.file?.split(": ").at(-1)}; writes ${JSON.stringify(M.workerd?.inc)}, after kill -9 and restart ${M.workerd?.after_restart}`, M.workerd?.result === "ok");
  row("M5", "harnesses on the official darwin Node", Object.entries(M.harnesses?.harnesses ?? {}).map(([h, v]) => `${h}: ${v.ok ? `initialize ${v.ms} ms, ${v.du_mb} MB` : JSON.stringify(v.error ?? v.deploy).slice(0, 200)}`).join("; "), Boolean(M.harnesses?.harnesses?.codex?.ok));
  const launches = (d.launches ?? []).map((x) => `${x.label}: ${x.hello ? "ran" : "no HELLO"}, page ${x.page_loaded ? "loaded" : "not loaded"}, first /whoami cookie ${x.first_cookie ?? "none"}`).join("; ");
  row("M6", "ad hoc DMG, launch, page, quarantine", d.build === "ok" ? `DMG ${d.dmg_mb} MB, ${d.signature}, verify ${d.verify}, nested node ${d.nested_node}; ${launches}; WebKit files ${JSON.stringify(d.webkit_files)}; quarantine: spctl ${JSON.stringify(d.quarantine?.spctl)}, exec ${d.quarantine?.exec?.hello ? "runs" : `refused ${JSON.stringify(d.quarantine?.exec?.exit)}`}, open ${JSON.stringify(d.quarantine?.open)}, after xattr -dr ${d.quarantine?.after_xattr_dr?.hello ? "runs" : "fails"}; firewall ${M.runner.firewall}` : `build ${d.build}: ${(d.err ?? d.error ?? "").slice(-300)}`, d.build === "ok" && d.signature === "adhoc" && d.launch === "app" && d.page_loaded === "yes");
  const nb = M.node_build ?? {};
  row("M7", "durations and caches", `cold cargo build --release -p alethio-node: ${nb.result} after ${Math.round((nb.ms ?? 0) / 1000)} s (${nb.crates} crates; ${(nb.errors ?? []).join(" ")}); cold tauri build of tauri-hello: ${Math.round((d.tauri_build_ms ?? 0) / 1000)} s; caches ${JSON.stringify(M.caches ?? {})}`, (nb.ms ?? 0) < 30 * 60_000);
  return { lines, rows };
}
