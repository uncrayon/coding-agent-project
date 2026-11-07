import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { onFreePort, startWorkerd } from "../dev/workerd.ts";

test("onFreePort: a port another socket takes before workerd binds it is retried on a new one", async () => {
  const data = mkdtempSync(join(tmpdir(), "cp-onfreeport-"));
  const ports: number[] = [];
  let thief: Server | null = null;
  try {
    const wd = await onFreePort(async (port) => {
      ports.push(port);
      if (!thief) {
        const s = createServer();
        await new Promise<void>((r) => s.listen(port, "127.0.0.1", r));
        thief = s;
      }
      return startWorkerd({ data, port, quiet: true });
    });
    try {
      assert.equal(ports.length, 2, `retried once: ${ports.join(", ")}`);
      assert.notEqual(ports[1], ports[0]);
      assert.equal(wd.port, ports[1]);
      assert.equal(await (await fetch(`${wd.url}/healthz`)).text(), "ok", "the second workerd answers");
    } finally {
      await wd.kill();
    }
  } finally {
    await new Promise<void>((r) => (thief ? thief.close(() => r()) : r()));
    rmSync(data, { recursive: true, force: true });
  }
});

test("onFreePort: a failure that is not a taken port is not retried", async () => {
  let calls = 0;
  await assert.rejects(
    onFreePort(async () => {
      calls++;
      throw new Error("workerd exited 1 before listening: config error");
    }),
    /config error/,
  );
  assert.equal(calls, 1);
});
