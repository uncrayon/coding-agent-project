/**
 * Scenario Z's Cloudflare cleanup: wipe the Worker's storage, then close its wipe binding by
 * redeploying without it and checking `/admin/wipe` answers 404 within `closeWithinMs`. The two steps are independent, so
 * a wipe refused for the quota still closes the binding, and the result says what was left and why.
 */
export async function cleanupCf({ name, wipeUntil, wipe, redeploy, wipeStatus, isQuota, closeWithinMs = 60_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const out = { wiped: null, data: null, disabled: null, closed_after_ms: null, failures: [] };
  try {
    out.wiped = await wipe();
    out.data = "deleted";
  } catch (e) {
    out.data = `kept: the wipe failed (${isQuota(e) ? "quota: " : ""}${String(e.message).slice(0, 160)})`;
    if (!isQuota(e)) out.failures.push(`z.cf_wipe: ${e.message}`);
  }
  let open = null;
  try {
    await redeploy();
    // Cloudflare can still serve the version before the deploy for a moment after it returns.
    let waited = 0;
    for (;;) {
      out.disabled = await wipeStatus();
      if (out.disabled === 404 || waited >= closeWithinMs) break;
      await sleep(2000);
      waited += 2000;
    }
    if (out.disabled === 404) out.closed_after_ms = waited;
    else open = `/admin/wipe answered ${out.disabled} ${closeWithinMs / 1000} s after the redeploy`;
  } catch (e) {
    open = `the redeploy without it failed: ${String(e.message).slice(0, 160)}`;
    out.failures.push(`z.cf_wipe_disabled: ${e.message}`);
  }
  out.kept = open ? `${name} (wipe binding ALETHIO_WIPE_UNTIL=${wipeUntil} still open: ${open})` : `${name} (no wipe binding)`;
  return out;
}
