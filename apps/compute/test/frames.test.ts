import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { T, close, closeOf, decode, encode, forwardable, json, keptHeaders, parse, same } from "../src/frames.ts";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const fixtures = JSON.parse(readFileSync(join(import.meta.dirname, "frames.json"), "utf8")) as { name: string; type: number; id: number; payload_utf8: string; hex: string }[];

test("every fixture encodes to its bytes and decodes back (the Rust end reads the same file)", () => {
  for (const f of fixtures) {
    const bytes = encode(f.type as never, f.id, f.payload_utf8);
    assert.equal(hex(bytes), f.hex, f.name);
    const back = decode(bytes)!;
    assert.equal(back.type, f.type, f.name);
    assert.equal(back.id, f.id, f.name);
    assert.equal(new TextDecoder().decode(back.payload), f.payload_utf8, f.name);
  }
});

test("a short or unknown frame does not decode", () => {
  assert.equal(decode(new Uint8Array([1, 0, 0])), null);
  assert.equal(decode(new Uint8Array([0x7f, 0, 0, 0, 1])), null);
  assert.throws(() => encode(T.WS_TEXT, -1));
  assert.throws(() => encode(T.WS_TEXT, 2 ** 32));
});

test("close carries its code and a bounded reason; JSON round-trips", () => {
  const f = decode(close(9, 4001, "x".repeat(500)))!;
  assert.deepEqual({ ...closeOf(f), len: closeOf(f).reason.length }, { code: 4001, reason: "x".repeat(120), len: 120 });
  assert.deepEqual(closeOf({ type: T.WS_CLOSE, id: 1, payload: new Uint8Array() }), { code: 1005, reason: "" });
  assert.deepEqual(parse(decode(json(T.HTTP_HEAD, 3, { method: "GET", path: "/git/r/info/refs", headers: [] }))!), { method: "GET", path: "/git/r/info/refs", headers: [] });
});

test("only the node link and the git proxy are forwardable", () => {
  assert.ok(forwardable("/node/connect", true));
  assert.ok(forwardable("/git/alethio-01J/info/refs?service=git-upload-pack", false));
  assert.ok(forwardable("/git/alethio-01J/git-upload-pack", false));
  for (const [path, up] of [
    ["/node/connect", false],
    ["/git/r/info/refs", true],
    ["/api/me", false],
    ["/api/pair/codes", false],
    ["/api/replication/force", false],
    ["/node/connect/../api/me", true],
    ["/git/../api/me", false],
    ["//evil/git/r/x", false],
    ["/git/r", false],
    ["git/r/x", false],
    ["/git/r\\x/y", false],
  ] as const)
    assert.equal(forwardable(path, up), false, `${path} ${up}`);
});

test("kept headers drop cookies, hop-by-hop and Cloudflare's own", () => {
  const h = new Headers({ authorization: "Bearer t", "content-type": "application/x-git-upload-pack-request", cookie: "a=b", "cf-connecting-ip": "1.2.3.4", connection: "close", "git-protocol": "version=2" });
  assert.deepEqual(new Map(keptHeaders(h)), new Map([["authorization", "Bearer t"], ["content-type", "application/x-git-upload-pack-request"], ["git-protocol", "version=2"]]));
});

test("secrets compare equal only when identical", () => {
  assert.ok(same("a".repeat(40), "a".repeat(40)));
  assert.ok(!same("a".repeat(40), "a".repeat(39)));
  assert.ok(!same("a".repeat(40), "a".repeat(39) + "b"));
  assert.ok(!same("", "x"));
});
