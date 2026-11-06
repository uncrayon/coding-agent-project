// The seventeen P0 rows of docs/M4-PLAN.md §5, judged from the probe's results: each row prints its
// PROBE_M4 line and says whether the observed value is one of the plan's allowed outcomes.
const MIB = 1024 * 1024;
/** A capture encoder passes when every step wrote what §1.3 says; a $real passes when it parses back to the same double. */
function captureOk(r) {
  const s = Object.fromEntries(r.steps.map((x) => [x.label, x]));
  const row = s.insert?.value?.[0]?.data;
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  return Boolean(
    s.install?.ok && row && row.b?.$hex === "00ff" && Number(row.r?.$real) === 0.1 && row.n?.$int === "9223372036854775807" && row.s === "h\u00e9llo \u{1F600}" &&
      s.upsert_update?.value?.length === 1 && s.upsert_update.value[0].op === "put" && s.upsert_update.value[0].data.s === "up" &&
      s.empty_blob_small_int?.value?.[0]?.data?.b?.$hex === "" && s.empty_blob_small_int.value[0].data.n === -42 &&
      s.composite_key_delete?.value?.[1]?.op === "del" && same(s.composite_key_delete.value[1].data, { a: "x", b: 7 }) &&
      same(s.delete?.value?.[0]?.data, { id: 2 }) && s.upsert_secondary_conflict_raises?.value?.raised === true && s.capture_off?.value?.length === 0,
  );
}
const okEnc = (t) => (t?.results ?? []).filter(captureOk).map((r) => r.encoder);
const step = (t, enc, label) => t?.results?.find((r) => r.encoder === enc)?.steps.find((x) => x.label === label)?.value;
const realText = (t) => step(t, "wrapped", "insert")?.[0]?.data?.r?.$real ?? null;
const int64Min = (t, enc) => {
  const v = step(t, enc, "int64_min");
  return v ? (v.raised ? `raises(${v.error.split(":").slice(0, 1).join("")})` : "captured") : "n/a";
};
const errText = (s) => String(s ?? "").replace(/\s+/g, " ").slice(0, 160);

export function evaluate(R) {
  const lines = [];
  const rows = [];
  const row = (n, fact, value, ok, stop = !ok) => rows.push({ n, fact, value, ok, stop });

  const cf = R.cf ?? {};
  const wd = cf.workerd ?? {};
  const encW = okEnc(wd.triggers);
  const encC = okEnc(cf.triggers);
  const encD = okEnc(R.celld?.triggers);
  const trig = (e, t) => (t ? (e.length ? "ok" : "fail") : "fail");
  const physical = encW.length > 0 && encC.length > 0;
  lines.push(`PROBE_M4 triggers workerd=${trig(encW, wd.triggers)} cf=${trig(encC, cf.triggers)} celld=${trig(encD, R.celld?.triggers)} repl_mode=${physical ? "physical" : "log+tables"}`);
  row(
    1,
    "triggers",
    `workerd=[${encW}] cf=[${encC}] celld=[${encD}] mode=${physical ? "physical" : "log+tables"}; 0.1 as $real: workerd ${realText(wd.triggers)}, cf ${realText(cf.triggers)}, celld ${realText(R.celld?.triggers)}; INT64_MIN under the plan's abs(): ${int64Min(cf.triggers, "plan")}, under explicit bounds: ${int64Min(cf.triggers, "wrapped")}`,
    Boolean(wd.triggers && cf.triggers),
    false,
  );

  const z = (r) => (r?.ok ? "ok" : "no");
  lines.push(`PROBE_M4 zlib_info workerd=${z(wd.zlib)} cf=${z(cf.zlib)}`);
  row(2, "zlib info", `workerd=${z(wd.zlib)} cf=${z(cf.zlib)} -> ${cf.zlib?.ok ? "node:zlib" : "pako 1.0.11"}`, Boolean(cf.zlib));

  const rb = Object.entries(cf.readback ?? {}).find(([, v]) => v.equal);
  lines.push(`PROBE_M4 module_readback=${rb ? `endpoint` : "none"}`);
  row(3, "module read-back", rb ? `endpoint ${rb[0]}` : `none; dry-run sha ${cf.deploy?.dry_run_sha256 === cf.deploy?.uploaded_sha256 ? "equals" : "differs from"} the local file`, Boolean(cf.readback));

  const r2 = R.r2 ?? {};
  lines.push(`PROBE_M4 r2=${r2.result === "refused" ? `refused:${r2.code}` : r2.result}`);
  row(4, "R2 bucket", r2.result === "refused" ? `refused ${r2.code} ${r2.message}` : `${r2.result}`, r2.result === "refused" || (r2.result === "created_and_deleted" && r2.delete_success));

  const chromium = cf.ws_chromium?.result ?? "fail";
  lines.push(`PROBE_M4 ws_proxy curl=${cf.ws_curl ?? "none"} chromium=${chromium}`);
  row(5, "WebSocket through the proxy", `curl=${cf.ws_curl} chromium=${chromium}${cf.ws_chromium?.error ? ` (${errText(cf.ws_chromium.error)})` : ""}`, cf.ws_curl === "101" && chromium === "ok");

  const envProxy = /^BODY probe ok/.test(cf.node_fetch?.with_flag ?? "");
  lines.push(`PROBE_M4 node_env_proxy=${envProxy ? "yes" : "no"}`);
  row(6, "Node fetch and HTTPS_PROXY", `with NODE_USE_ENV_PROXY=1: ${cf.node_fetch?.with_flag}; without: ${cf.node_fetch?.without_flag}`, Boolean(cf.node_fetch), false);

  const c = R.celld ?? {};
  const celldOk = c.probe?.started && encD.length > 0 && c.import_page?.ok && c.bundle?.started && /^ok 200$/.test(c.bundle?.healthz ?? "");
  const celldWhy = !c.probe?.started ? `probe worker: ${errText(c.probe?.error)}` : !encD.length ? "triggers fail" : !c.import_page?.ok ? `import: ${errText(JSON.stringify(c.import_page))}` : !c.bundle?.started ? `bundle: ${errText(c.bundle?.error)}` : `healthz ${c.bundle?.healthz}`;
  lines.push(`PROBE_M4 celld=${celldOk ? "ok" : `blocked:${celldWhy}`}`);
  row(7, "Celld runs the bundle", celldOk ? `ok (healthz ${c.bundle.healthz}, /api/me ${c.bundle.api_me}; zlib info ${c.zlib?.ok ? "ok" : "no"}; a docker -e variable is ${c.env_keys?.includes("ALETHIO_ENV_ONLY") ? "" : "not "}a binding)` : `blocked: ${celldWhy}`, Boolean(R.celld), false);

  const e = R.egress ?? {};
  const dca = e.direct_with_ca ?? {};
  const direct = dca.cloudflare && dca.cloudflare !== "000" ? `open:sandbox_tls_no_credentials(cf=${dca.cloudflare},deepseek=${dca.deepseek})` : `blocked:${errText(e.direct)}`;
  lines.push(`PROBE_M4 bridge_model_call=${e.model_status === "200" ? "ok" : `fail:${e.model_status}`} forwarder_cf_api=${e.cf_connect} direct_egress=${direct}`);
  row(8, "node 2 egress", `model ${e.model_status} reply=${JSON.stringify(e.model_reply)}; forwarder CONNECT api.cloudflare.com ${e.cf_connect}; direct without the CA ${e.direct}; direct with the session CA: api.cloudflare.com ${dca.cloudflare} ${errText(dca.cloudflare_body)}, api.deepseek.com ${dca.deepseek}`, e.model_status === "200" && e.cf_connect === "403");

  const h = R.node2?.harnesses ?? {};
  const ready = Object.entries(h).filter(([, v]) => v.state === "ready").map(([k]) => k);
  lines.push(`PROBE_M4 node2_harnesses=${ready.join(",") || "none"}`);
  row(9, "node 2 harnesses", Object.entries(h).map(([k, v]) => `${k}=${v.state}`).join(" "), ready.includes("codex"));

  const ct = R.container ?? {};
  const peers = ct.peers ?? [];
  const allNs = peers.length > 0 && peers.every((p) => p.same_pidns);
  const setsid = peers.some((p) => p.other_pgrp && p.same_pidns && /node/.test(p.cmd ?? ""));
  const cg = peers.length && peers.every((p) => p.cgroup_names_container) ? "names_container" : "no";
  lines.push(`PROBE_M4 container_turn=${ct.stop_reason === "end_turn" ? "ok" : `fail:${ct.stop_reason ?? errText(ct.error)}`} peer=${allNs ? "pidns" : "unbound"} setsid_child=${setsid ? "bound" : "unbound"} cgroup=${cg}`);
  row(10, "container harness", `stop=${ct.stop_reason} reply=${JSON.stringify(ct.reply)} peers=${peers.map((p) => `${p.cmd}(pgrp ${p.pgrp}${p.other_pgrp ? ", other group" : ""}) pidns=${p.same_pidns}`).join("; ")}`, ct.stop_reason === "end_turn" && allNs && setsid);

  const d = R.dolt ?? {};
  lines.push(`PROBE_M4 dolt=${d.result === "ok" ? `ok sha256=${d.sha256} ms=${d.ms}` : `blocked:${errText(d.error ?? JSON.stringify(d.calls))}`}`);
  row(11, "dolt on the host", d.result === "ok" ? `ok ${d.bytes} bytes, slowest call ${d.ms} ms` : `blocked ${errText(d.error)}`, Boolean(R.dolt), false);

  const ob = wd.outbound ?? {};
  const outboundOk = ob.status === 200 && /probe ok/.test(ob.body ?? "");
  lines.push(`PROBE_M4 workerd_outbound=${outboundOk ? "ok" : `fail:${errText(JSON.stringify(ob))}`}`);
  row(12, "workerd outbound", `${ob.status} ${errText(ob.body ?? ob.error)}`, outboundOk);

  const packs = cf.packs ?? [];
  for (const p of packs) lines.push(`PROBE_M4 pack_cf ${p.mib}MiB=${p.result}`);
  const passing = packs.filter((p) => p.result === "ok");
  const maxPack = passing.length ? Math.max(...passing.map((p) => p.mib)) : 0;
  const maxObj = passing.length ? Math.max(...passing.map((p) => p.largest_object / MIB)) : 0;
  const limits = { pack: Math.min(maxPack / 2, 32), object: Math.min(maxObj / 2, 16) };
  lines.push(`PROBE_M4 limits pack=${limits.pack}MiB object=${limits.object}MiB`);
  row(13, "pack size on Cloudflare", packs.map((p) => `${p.mib}=${p.result}`).join(" "), packs.find((p) => p.mib === 4)?.result === "ok");

  const pl = cf.plan ?? {};
  const rowsDay = pl.plan === "workers-free" ? pl.do_rows_written_day_free : null;
  const budget = rowsDay ? Math.floor(rowsDay / 4) : null;
  lines.push(`PROBE_M4 plan=${pl.plan} do_rows_written_day=${rowsDay} subrequests=${pl.subrequests_free} cpu_ms=${pl.worker_cpu_ms_free} analytics=${cf.analytics?.result ?? "no"} cf_row_budget=${budget}`);
  row(14, "plan, quotas and cost", `plan=${pl.plan} usage_model=${pl.usage_model} rows_written/day=${rowsDay} requests/day=${pl.do_requests_day_free} subrequests=${pl.subrequests_free} worker_cpu=${pl.worker_cpu_ms_free}ms do_cpu=${pl.do_cpu_s_per_request}s analytics=${cf.analytics?.result}${cf.analytics?.rows_written ? ` (${cf.analytics.rows_written} rows written)` : ` (${errText(cf.analytics?.reason)})`}`, Boolean(budget), false);

  const ap = cf.apply ?? [];
  for (const a of ap) lines.push(`PROBE_M4 apply_cf ${a.entries}=${a.result === "ok" ? "ok" : "error"}`);
  const apOk = ap.filter((a) => a.result === "ok");
  const ship = apOk.length ? apOk.reduce((m, a) => (a.entries > m.entries ? a : m)) : { entries: 0, bytes: 0 };
  const shipBytes = ship.entries ? (ship.entries / 64) * MIB : 0;
  lines.push(`PROBE_M4 ship_max entries=${ship.entries} bytes=${shipBytes}`);
  row(15, "apply cost on Cloudflare", `${ap.map((a) => `${a.entries}=${a.result}`).join(" ")} one_mib_entry=${cf.apply_one_mib_entry} snapshot_page=${cf.snapshot_page?.result}`, cf.apply_one_mib_entry === "ok");

  const dev = R.dev ?? {};
  const EIGHT = ["UserDO", "SessionDO", "NodeDO", "RegistryDO", "SwarmDO", "TaskBoardDO", "TopicDO", "RepoDO"];
  const devOk = dev.state === "absent" || (dev.state === "present" && ["v3", "v4"].includes(dev.tag) && dev.classes.every((x) => EIGHT.includes(x)));
  lines.push(`PROBE_M4 alethio_dev=${dev.state === "absent" ? "absent" : `present tag=${dev.tag} classes=${dev.classes?.join(",")}`}`);
  row(16, "alethio-dev state", dev.state === "absent" ? `absent (${dev.code} ${dev.message})` : `present ${dev.tag}`, devOk);

  const disk = R.disk ?? {};
  lines.push(`PROBE_M4 disk free_gb=${disk.free_gb} target_gb=${disk.target_gb}`);
  row(17, "disk", `start ${R.disk_start?.free_gb} GB free, end ${disk.free_gb} GB, target ${disk.target_gb} GB, .probe ${disk.probe_gb} GB`, (R.disk_start?.free_gb ?? 0) >= 12);

  return { lines, rows, data: { physical, zlib: cf.zlib?.ok ? "node:zlib" : "pako", limits, ship: { entries: ship.entries, bytes: shipBytes }, budget, ready } };
}
