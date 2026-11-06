// Polls a SessionDO's SQLite file and sends SIGKILL to workerd in the window after `eid` commits
// and before the session's alarm records the kick (`kicked_seq`). Exit 0 on a kill in the window,
// 2 when the kick finished first, 3 on timeout. Runs as its own process so the poll loop can spin.
import { DatabaseSync } from "node:sqlite";

const [file, eid, pid] = process.argv.slice(2) as [string, string, string];
const db = new DatabaseSync(file, { readOnly: true });
const row = db.prepare("SELECT seq, (SELECT value FROM local_meta WHERE key = 'kicked_seq') AS kicked FROM events WHERE eid = ?");
process.stdout.write("READY\n");
const end = Date.now() + 10_000;
while (Date.now() < end) {
  const r = row.get(eid) as { seq: number; kicked: string | null } | undefined;
  if (!r) continue;
  if (Number(r.kicked ?? 0) >= r.seq) process.exit(2);
  process.kill(Number(pid), "SIGKILL");
  process.exit(0);
}
process.exit(3);
