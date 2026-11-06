// macOS row M4 of docs/M5-PLAN.md §5: one Durable Object on localDisk storage. POST /inc adds a
// row; GET /count answers the row count. Run by macos.mjs, killed with SIGKILL between writes and
// the read, so the count proves the write reached disk.
export class Counter {
  constructor(state) {
    this.sql = state.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS hits (id INTEGER PRIMARY KEY, at INTEGER)");
  }
  async fetch(req) {
    if (req.method === "POST") this.sql.exec("INSERT INTO hits (at) VALUES (?)", Date.now());
    return new Response(String(this.sql.exec("SELECT count(*) AS n FROM hits").one().n));
  }
}
export default {
  fetch(req, env) {
    return env.COUNTER.get(env.COUNTER.idFromName("probe")).fetch(req);
  },
};
