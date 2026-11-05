const base = process.argv[2];
const name = "spike-room";

const observe = (key, value) =>
  console.log(`OBSERVE ${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`);

async function get(path) {
  const res = await fetch(base + path);
  const text = await res.text();
  if (!res.ok) throw new Error(`${path} -> ${res.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function step(key, fn) {
  try {
    observe(key, await fn());
  } catch (err) {
    observe(key, `ERROR ${err.message.replace(/\s+/g, " ")}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await step("sql_exec_write_read", async () => {
  await get(`/sql-put/${name}?k=a&v=1`);
  await get(`/sql-put/${name}?k=b&v=2`);
  await get(`/sql-put/${name}?k=a&v=3`);
  return get(`/sql-get/${name}`);
});

await step("sql_isolation_per_name", () => get(`/sql-get/${name}-empty`));

await step("idFromName_and_getByName_same_object", () => get(`/addr/${name}`));

await step("alarm_set_and_fire", async () => {
  const armed = await get(`/alarm-arm/${name}?ms=1000`);
  const deadline = Date.now() + 15000;
  let status;
  while (Date.now() < deadline) {
    status = await get(`/alarm-status/${name}`);
    if (status.fired > 0 && !status.pending) break;
    await sleep(250);
  }
  return { ...armed, ...status };
});

await step("do_rpc_room_to_ledger", async () => {
  const a = await get(`/rpc/${name}?amount=5`);
  const b = await get(`/rpc/${name}?amount=7`);
  return [a, b];
});

await step("hibernatable_websocket", async () => {
  const wsUrl = base.replace(/^http/, "ws") + `/ws/${name}`;
  const ws = new WebSocket(wsUrl);
  const replies = [];
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("websocket timeout")), 10000);
    ws.addEventListener("open", () => ws.send("ping-1"));
    ws.addEventListener("message", (ev) => {
      replies.push(JSON.parse(ev.data));
      if (replies.length === 1) ws.send("ping-2");
      else {
        clearTimeout(timer);
        resolve();
      }
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("websocket error"));
    });
  });
  const closed = new Promise((resolve) => ws.addEventListener("close", (ev) => resolve(ev.code)));
  ws.close(1000, "done");
  const code = await Promise.race([closed, sleep(5000).then(() => "no-close")]);
  return { replies, closeCode: code };
});
