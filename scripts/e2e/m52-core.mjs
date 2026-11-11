// The run's report, lock and verdict (docs/M5.2-PLAN.md §6).
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Output of the run: every line goes to stdout and is kept for the GAP check. */
export class Report {
  constructor(write = (l) => console.log(l)) {
    this.write = write;
    this.lines = [];
    this.failures = [];
    this.pending = [];
    this.gapsPrinted = [];
    this.facts = { storage: null };
  }

  out(line) {
    this.lines.push(line);
    this.write(line);
  }

  observe(key, value) {
    this.out(`OBSERVE ${key}: ${value}`);
  }

  skip(id, reason) {
    this.out(`SKIP ${id} ${reason}`);
  }

  gap(id) {
    this.gapsPrinted.push(id);
    this.out(`GAP ${id}`);
  }

  /** A step that needs a unit not built yet. The run cannot PASS while one is pending. */
  waiting(id, unit, why = "") {
    this.pending.push({ id, unit });
    this.out(`PENDING ${id} ${unit}${why ? ` ${why}` : ""}`);
  }

  /** A model-driven step with no reply to judge. The leg cannot PASS, and says so. */
  inconclusive(why) {
    this.pending.push({ id: "inconclusive", unit: "live_precondition" });
    this.out(`INCONCLUSIVE ${why}`);
  }

  expect(name, ok, detail = "") {
    if (ok) this.out(`CHECK ok ${name}`);
    else {
      this.failures.push(name);
      this.out(`CHECK FAIL ${name}${detail ? `: ${detail}` : ""}`);
    }
    return ok;
  }

  get text() {
    return this.lines.join("\n");
  }
}

/** `.e2e/m52.lock` holding the run's pid; a lock whose pid is gone is taken over. */
export function acquireLock(path) {
  mkdirSync(join(path, ".."), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx");
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return () => rmSync(path, { force: true });
    } catch {
      const holder = Number(readFileSync(path, "utf8")) || 0;
      let alive = false;
      try {
        process.kill(holder, 0);
        alive = holder !== 0;
      } catch {}
      if (alive) return null;
      rmSync(path, { force: true });
    }
  }
  return null;
}

export function verdictOf(report, { gapCheck, violations, extra = [] }) {
  const reasons = [];
  if (report.failures.length) reasons.push(`${report.failures.length} check${report.failures.length > 1 ? "s" : ""} failed (${report.failures.slice(0, 3).join("; ")})`);
  if (gapCheck && !gapCheck.ok) reasons.push(`GAP check: unexpected=[${gapCheck.unexpected}] inapplicable=[${gapCheck.inapplicable}] missing=[${gapCheck.missing}]`);
  if (violations?.length) reasons.push(`non-loopback outbound: ${violations.map((v) => `${v.command}->${v.remote}`).join(", ")}`);
  reasons.push(...extra.filter((e) => e.startsWith("FAIL")).map((e) => e.slice(5)));
  if (reasons.length) return { word: "FAIL", reason: reasons.join("; ") };
  if (report.pending.length) return { word: "INCONCLUSIVE", reason: `${report.pending.length} step${report.pending.length > 1 ? "s" : ""} pending on ${[...new Set(report.pending.flatMap((p) => p.unit.split("+")))].join(", ")}` };
  return { word: "PASS", reason: "every scenario step ran and passed" };
}

