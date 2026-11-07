/**
 * Scenario Z's Cloudflare cleanup: wipe the Worker's storage, then close its wipe binding by
 * redeploying without it and checking `/admin/wipe` answers 404. The two steps are independent, so
 * a wipe refused for the quota still closes the binding, and the result says what was left and why.
 */
export async function cleanupCf({ name, wipeUntil, wipe, redeploy, wipeStatus, isQuota }) {
  const out = { wiped: null, data: null, disabled: null, failures: [] };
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
    out.disabled = await wipeStatus();
    if (out.disabled !== 404) open = `/admin/wipe answered ${out.disabled} after the redeploy`;
  } catch (e) {
    open = `the redeploy without it failed: ${String(e.message).slice(0, 160)}`;
    out.failures.push(`z.cf_wipe_disabled: ${e.message}`);
  }
  out.kept = open ? `${name} (wipe binding ALETHIO_WIPE_UNTIL=${wipeUntil} still open: ${open})` : `${name} (no wipe binding)`;
  return out;
}
