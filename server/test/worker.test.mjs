// Tests for src/worker.ts routing: STORAGE "kv" (0.5.0 behavior, the way back) and the Durable Object path,
// and the switch from one to the other on the same data. The OAuth library is a stub (test/stub-oauth-provider.ts).
import { test } from "node:test"; import assert from "node:assert/strict";
import { worker, keyFingerprint } from "../build/worker.mjs";
import { WorkspaceObject, blobName } from "../build/node.mjs";
import { fakeSql, fakeR2, fakeKV } from "./fakes.mjs";

const KEY = "test-key-0123456789abcdef"; const WS = "ws-testlocal"; const ORIGIN = "https://maxey0-mcp.test";

/** A Durable Object namespace whose objects are real WorkspaceObjects on fake SQLite, R2 and KV. Records each request. */
function doNamespace(objEnv) {
  const objs = new Map(); const seen = []; const alarms = [];
  return { objs, seen, alarms,
    idFromName: (name) => ({ name }),
    get: ({ name }) => ({ fetch: (req) => {
      seen.push({ name, headers: Object.fromEntries(req.headers), url: req.url });
      if (!objs.has(name)) {
        const s = fakeSql(); let pending = null;
        const state = { storage: { sql: s.sql, transactionSync: s.transactionSync, getAlarm: async () => pending, setAlarm: async (t) => { alarms.push(t); pending = t; } } };
        objs.set(name, new WorkspaceObject(state, objEnv));
      }
      return objs.get(name).fetch(req);
    } }) };
}
function makeEnv({ storage, kv = fakeKV(), r2 = fakeR2(), withKV = true } = {}) {
  const env = { WORKSPACE_KEY: KEY, WORKSPACE_ID: WS, PUBLIC_URL: ORIGIN, LEGACY_KEY_URL: "on", OAUTH_KV: fakeKV(), FILES: r2 };
  if (storage) env.STORAGE = storage;
  if (withKV) env.MAXEY0_KV = kv;
  env.WORKSPACE_DO = doNamespace({ FILES: r2, MAXEY0_KV: withKV ? kv : undefined, WORKSPACE_KEY: KEY });
  return env;
}
let id = 0;
const rpc = (name, args = {}) => ({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } });
async function post(env, path, body, headers = {}) {
  return worker.fetch(new Request(ORIGIN + path, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer t", ...headers }, body: JSON.stringify(body) }), env, {});
}
const signedIn = async (scope = ["maxey0"]) => ({ "x-test-props": JSON.stringify({ props: { kg: await keyFingerprint(KEY) }, scope }) });
async function call(env, name, args, how = "legacy") {
  const r = how === "legacy" ? await post(env, `/mcp/${KEY}`, rpc(name, args)) : await post(env, "/mcp", rpc(name, args), await signedIn());
  assert.equal(r.status, 200, `${name}: ${r.status}`); const j = await r.json(); assert.ok(!j.error, JSON.stringify(j.error)); return j.result;
}

test('STORAGE "kv": both routes read and write the 0.4.0 KV store; the Durable Object is never used', async () => {
  const kv = fakeKV(); const env = makeEnv({ storage: "kv", kv });
  await call(env, "scw_create", { name: "Kv", description: "d" });
  await call(env, "scw_add_file", { scwId: "Kv", name: "a.md", content: "from kv" }, "oauth");
  const doc = JSON.parse(await kv.get(`ws:${WS}`)); assert.deepEqual(doc.scws.map((s) => s.name), ["Kv"]);
  const read = await call(env, "scw_read_file", { scwId: "Kv", fileId: doc.scws[0].files?.[0]?.id ?? "a.md" }, "oauth");
  assert.equal(read.content[0].text, "from kv");
  assert.equal(env.WORKSPACE_DO.seen.length, 0);
  assert.equal((await worker.fetch(new Request(ORIGIN + "/health"), env, {})).status, 200);
  assert.equal(env.WORKSPACE_DO.seen.length, 0);
});

test('STORAGE "kv" without MAXEY0_KV bound answers 500, not an empty workspace', async () => {
  const env = makeEnv({ storage: "kv", withKV: false });
  assert.equal((await post(env, `/mcp/${KEY}`, rpc("maxey0_get_workspace"))).status, 500);
});

test("Durable Object path: signed-in, legacy and page requests go to the workspace's object, without the token", async () => {
  const env = makeEnv();
  await call(env, "scw_create", { name: "Do", description: "d" });
  await call(env, "maxey0_get_workspace", {}, "oauth");
  assert.equal((await worker.fetch(new Request(ORIGIN + "/health"), env, {})).status, 200);
  const seen = env.WORKSPACE_DO.seen;
  assert.equal(seen.length, 3); assert.ok(seen.every((s) => s.name === WS));
  assert.deepEqual(seen.map((s) => s.headers["x-maxey0-forward"]), ["mcp", "mcp", "page"]);
  assert.ok(seen.every((s) => !("authorization" in s.headers)));
  assert.equal(await env.MAXEY0_KV.get(`ws:${WS}`), null, "nothing written to KV");
});

test("wrong legacy key, wrong scope and a changed workspace key are refused in both modes", async () => {
  for (const storage of ["kv", undefined]) {
    const env = makeEnv({ storage });
    assert.equal((await post(env, "/mcp/not-the-key-0000000000000000", rpc("maxey0_get_workspace"))).status, 404);
    assert.equal((await post(env, "/mcp", rpc("maxey0_get_workspace"), await signedIn(["other"]))).status, 403);
    const stale = { "x-test-props": JSON.stringify({ props: { kg: "0000000000000000" }, scope: ["maxey0"] }) };
    assert.equal((await post(env, "/mcp", rpc("maxey0_get_workspace"), stale)).status, 401);
    assert.equal(env.WORKSPACE_DO.seen.length, 0);
    env.LEGACY_KEY_URL = "off";
    assert.notEqual((await post(env, `/mcp/${KEY}`, rpc("maxey0_get_workspace"))).status, 200, "legacy route off");
  }
});

test('switching STORAGE from "kv" to the Durable Object keeps everything written in "kv" mode', async () => {
  const kv = fakeKV(); const r2 = fakeR2();
  const before = makeEnv({ storage: "kv", kv, r2 });
  await call(before, "scw_create", { name: "Carry", description: "d" });
  const added = await call(before, "scw_add_file", { scwId: "Carry", name: "c.md", content: "carried over" });
  const fileId = JSON.parse(await kv.get(`ws:${WS}`)).scws[0].files[0].id;
  const after = makeEnv({ kv, r2 }); // same KV and R2, STORAGE unset = Durable Object
  const ws = (await call(after, "maxey0_get_workspace", {}, "oauth")).structuredContent.workspace;
  assert.deepEqual(ws.scws.map((s) => s.name), ["Carry"]);
  assert.equal((await call(after, "scw_read_file", { scwId: "Carry", fileId }, "oauth")).content[0].text, "carried over");
  const obj = after.WORKSPACE_DO.objs.get(WS);
  for (let i = 0; i < 5 && obj.store.meta("backfill") !== "done"; i++) await obj.alarm();
  assert.equal(obj.store.meta("backfill"), "done");
  assert.equal(r2.m.get(blobName(WS, fileId)), "carried over");
  const health = await (await worker.fetch(new Request(ORIGIN + "/health"), after, {})).json();
  assert.deepEqual(health.storage, { mode: "do", move: "done", files: 1, missed: 0 });
  assert.equal(health.server.version, "0.6.0");
  await call(after, "scw_create", { name: "New", description: "d" });
  assert.deepEqual(JSON.parse(await kv.get(`ws:${WS}`)).scws.map((s) => s.name), ["Carry"], "KV untouched after the switch");
  void added;
});
