// Tests for the 0.6.0 storage: SqlStore and WorkspaceObject (src/sql-store.ts, src/workspace-object.ts).
// The Durable Object's SQLite is node:sqlite, R2 and KV are in-memory fakes, so this runs without Cloudflare.
// What wrangler dev adds on top (the real Durable Object runtime, R2 and alarms) is checked by test/e2e.mjs.
import { test } from "node:test"; import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { handleRequest, handleMcpPost, KVStore, MemoryKV, SqlStore, WorkspaceObject, FORWARD_HEADER, WS_HEADER, DOC_PART_CHARS, OLD_TICKET_WINDOW_MS, blobName } from "../build/node.mjs";

const WS = "ws-testlocal";
const tick = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeSql() {
  const db = new DatabaseSync(":memory:");
  const sql = { exec(q, ...b) { const st = db.prepare(q); const rows = /^\s*(SELECT|WITH)/i.test(q) ? st.all(...b) : (st.run(...b), []); return { toArray: () => rows }; } };
  const transactionSync = (fn) => { db.exec("BEGIN"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } };
  return { db, sql, transactionSync };
}
function fakeR2({ delay = 0, failDelete = false } = {}) {
  const m = new Map(); const ops = { get: 0, put: 0, delete: 0 };
  return { m, ops,
    async get(k) { ops.get++; await tick(delay); return m.has(k) ? { text: async () => m.get(k) } : null; },
    async put(k, v) { ops.put++; await tick(delay); m.set(k, v); },
    async delete(k) { ops.delete++; await tick(delay); if (failDelete) throw new Error("R2 unavailable"); m.delete(k); } };
}
/** MemoryKV plus list() with a cursor, as Cloudflare KV has. Counts reads. */
function fakeKV() {
  const kv = new MemoryKV(); kv.reads = 0; kv.lists = 0;
  const get = kv.get.bind(kv); kv.get = async (k) => { kv.reads++; return get(k); };
  kv.list = async ({ prefix, cursor, limit = 1000 }) => {
    kv.lists++;
    const all = [...kv.data.keys()].filter((k) => k.startsWith(prefix)).sort();
    const start = cursor ? Number(cursor) : 0; const keys = all.slice(start, start + limit).map((name) => ({ name }));
    const end = start + keys.length; return end >= all.length ? { keys, list_complete: true } : { keys, list_complete: false, cursor: String(end) };
  };
  return kv;
}
function makeObject({ kv, r2 = fakeR2() } = {}) {
  const s = fakeSql(); const alarms = []; let pending = null;
  // Like Cloudflare: an alarm is pending from setAlarm until it runs (or is given up).
  const state = { storage: { sql: s.sql, transactionSync: s.transactionSync, getAlarm: async () => pending, setAlarm: async (t) => { alarms.push(t); pending = t; } } };
  const obj = new WorkspaceObject(state, { FILES: r2, MAXEY0_KV: kv, WORKSPACE_KEY: "test-key-0123456789abcdef" });
  let id = 0;
  const send = (kind, path, body, ws = WS) => obj.fetch(new Request("https://x.test" + path, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", [FORWARD_HEADER]: kind, [WS_HEADER]: ws }, body: body ? JSON.stringify(body) : undefined }));
  const call = async (name, args = {}) => { const r = await send("mcp", "/mcp", { jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }); assert.equal(r.status, 200); return (await r.json()).result; };
  const clearAlarm = () => { pending = null; };
  return { obj, state, alarms, clearAlarm, r2, db: s.db, send, call };
}
/** A 0.4.0 workspace in KV: one SCW with two files, one artifact body, one more file the document no longer lists. */
async function seedOldKV(kv) {
  const w = { id: WS, scws: [{ id: "scw-old", name: "Old", description: "from 0.4.0", createdAt: "2026-11-01T00:00:00Z", files: [
    { id: "f1", name: "a.md", mime: "text/plain", size: 5, encoding: "text", region: "durable", addedBy: "claude", addedAt: "2026-11-01T00:00:00Z" },
    { id: "f2", name: "b.md", mime: "text/plain", size: 5, encoding: "text", region: "durable", addedBy: "claude", addedAt: "2026-11-01T00:00:00Z" }] }],
    agents: [], loops: [], gates: [], plans: [], events: [], updatedAt: "2026-11-01T00:00:00Z" };
  await kv.put(`ws:${WS}`, JSON.stringify(w));
  await kv.put(`file:${WS}:f1`, "hello"); await kv.put(`file:${WS}:f2`, "world");
  await kv.put(`file:${WS}:art-a1`, "<h1>artifact</h1>"); await kv.put(`file:${WS}:stray`, "orphan");
  await kv.put("file:ws-other:x", "another workspace");
  return w;
}

test("the object refuses requests the worker didn't forward, and a second workspace", async () => {
  const { obj, send } = makeObject();
  assert.equal((await obj.fetch(new Request("https://x.test/mcp", { method: "POST", body: "{}" }))).status, 404);
  assert.equal((await send("page", "/health")).status, 200);
  assert.equal((await send("page", "/health", undefined, "ws-other")).status, 500);
});

test("migration: the 0.4.0 document and files are read through from KV once, then served from SQLite and R2", async () => {
  const kv = fakeKV(); await seedOldKV(kv);
  const { call, r2, alarms } = makeObject({ kv });
  const ws = (await call("maxey0_get_workspace")).structuredContent.workspace;
  assert.deepEqual(ws.scws.map((s) => s.name), ["Old"]);
  assert.equal(alarms.length, 1, "first request schedules the background copy");
  const read = await call("scw_read_file", { scwId: "scw-old", fileId: "f1" });
  assert.equal(read.content[0].text, "hello");
  assert.equal(r2.m.get(blobName(WS, "f1")), "hello");
  await kv.delete(`ws:${WS}`); await kv.delete(`file:${WS}:f1`); const before = kv.reads;
  assert.equal((await call("scw_read_file", { scwId: "scw-old", fileId: "f1" })).content[0].text, "hello");
  assert.equal((await call("maxey0_get_workspace")).structuredContent.workspace.scws.length, 1);
  assert.equal(kv.reads, before, "no KV reads once a key is copied");
});

test("background copy: every old file of this workspace comes over, a page at a time, and nothing else", async () => {
  const kv = fakeKV(); await seedOldKV(kv);
  const { obj, call, r2, alarms } = makeObject({ kv });
  await call("maxey0_get_workspace");
  let steps = 0;
  while (true) { const n = alarms.length; await obj.alarm(); steps++; if (alarms.length === n) break; assert.ok(steps < 20); }
  for (const id of ["f1", "f2", "art-a1", "stray"]) assert.ok(r2.m.has(blobName(WS, id)), id);
  assert.ok(![...r2.m.keys()].some((k) => k.includes("ws-other")));
  assert.equal(obj.store.meta("backfill"), "done"); assert.equal(obj.store.meta("backfill_copied"), "4");
  await obj.alarm(); assert.equal(obj.store.meta("backfill_copied"), "4", "a finished copy does nothing more");
});

test("background copy with a page size of 1 resumes from its cursor", async () => {
  const kv = fakeKV(); await seedOldKV(kv);
  const { obj } = makeObject({ kv });
  obj.store.setMeta("ws", WS);
  const done = [];
  for (let i = 0; i < 10 && !done.at(-1); i++) done.push(await obj.store.backfillStep(WS, 1));
  assert.deepEqual(done, [false, false, false, true]);
  assert.equal(obj.store.meta("backfill_copied"), "4"); assert.equal(kv.lists, 4);
});

test("a file deleted after the switch is not brought back from KV", async () => {
  const kv = fakeKV(); await seedOldKV(kv);
  const { obj, call, r2 } = makeObject({ kv });
  await call("maxey0_ui_action", { action: "file.delete", payload: { scwId: "scw-old", fileId: "f2" } });
  while (!(await obj.store.backfillStep(WS))) {}
  assert.ok(!r2.m.has(blobName(WS, "f2")));
  assert.equal(await obj.store.getFile(WS, "f2"), null);
  const scw = (await call("maxey0_get_workspace")).structuredContent.workspace.scws[0];
  assert.deepEqual(scw.files.map((f) => f.id), ["f1"]);
});

test("a file written after the switch is not overwritten by the old copy", async () => {
  const kv = fakeKV(); await seedOldKV(kv);
  const { obj } = makeObject({ kv });
  await obj.store.putFile(WS, "f1", "new text");
  while (!(await obj.store.backfillStep(WS))) {}
  assert.equal(await obj.store.getFile(WS, "f1"), "new text");
});

test("concurrent requests can't lose a write: the object runs them one at a time", async () => {
  const kv = fakeKV(); const r2 = fakeR2({ delay: 5 });
  const { call } = makeObject({ kv, r2 });
  await call("scw_create", { name: "Box", description: "d" });
  await Promise.all(Array.from({ length: 12 }, (_, i) => call("scw_add_file", { scwId: "Box", name: `n${i}.md`, content: `c${i}` })));
  const box = (await call("maxey0_get_workspace")).structuredContent.workspace.scws[0];
  assert.equal(box.files.length, 12);
});

test("control: the same calls without the object's queue do lose writes (why the queue exists)", async () => {
  const s = fakeSql(); const store = new SqlStore(s.sql, fakeR2({ delay: 5 }), s.transactionSync);
  let id = 0; const post = (name, args) => handleMcpPost(new Request("https://x.test/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }) }), store, WS, "https://x.test");
  await post("scw_create", { name: "Box", description: "d" });
  await Promise.all(Array.from({ length: 12 }, (_, i) => post("scw_add_file", { scwId: "Box", name: `n${i}.md`, content: `c${i}` })));
  const w = await store.getWorkspace(WS);
  assert.ok(w.scws[0].files.length < 12, `expected lost writes, got ${w.scws[0].files.length}`);
});

test("a JSON-RPC batch runs its calls in order, so none is lost (also on the 0.4.0 KV store)", async () => {
  const KEY = "test-key-0123456789abcdef"; const store = new KVStore(new MemoryKV());
  const batch = Array.from({ length: 6 }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "tools/call", params: { name: "scw_create", arguments: { name: `S${i}`, description: "d" } } }));
  const r = await handleRequest(new Request(`https://x.test/mcp/${KEY}`, { method: "POST", body: JSON.stringify(batch) }), store, { workspaceKey: KEY });
  const out = await r.json(); assert.deepEqual(out.map((x) => x.id), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual((await store.getWorkspace(`ws-${KEY.slice(0, 8)}`)).scws.map((s) => s.name), ["S0", "S1", "S2", "S3", "S4", "S5"]);
});

test("a document bigger than one row is split across rows, and shrinks cleanly", async () => {
  const s = fakeSql(); const store = new SqlStore(s.sql, fakeR2(), s.transactionSync);
  const w = await store.getWorkspace(WS); w.scws.push({ id: "big", name: "Big", description: "é".repeat(DOC_PART_CHARS * 2 + 10), files: [], createdAt: "x" });
  await store.putWorkspace(w);
  const rows = s.db.prepare("SELECT part, length(CAST(body AS BLOB)) AS bytes FROM doc WHERE ws = ?").all(WS);
  assert.equal(rows.length, 3); assert.ok(rows.every((r) => r.bytes <= 1048576), "each row at most 1 MB");
  assert.equal((await store.getWorkspace(WS)).scws[0].description.length, DOC_PART_CHARS * 2 + 10);
  w.scws = []; await store.putWorkspace(w);
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM doc").get().n, 1);
  assert.deepEqual((await store.getWorkspace(WS)).scws, []);
});

test("a 4 MB file goes to R2, not into SQLite", async () => {
  const s = fakeSql(); const r2 = fakeR2(); const store = new SqlStore(s.sql, r2, s.transactionSync);
  const big = "x".repeat(4 * 1024 * 1024);
  await store.putFile(WS, "big", big);
  assert.equal((await store.getFile(WS, "big")).length, big.length);
  assert.equal(s.db.prepare("SELECT size FROM files WHERE id = 'big'").get().size, big.length);
  assert.equal(s.db.prepare("SELECT max(length(v)) AS n FROM meta").get().n < 100, true);
});

test("tickets expire; 0.4.0 tickets in KV are honored only for the first hour", async () => {
  const kv = fakeKV(); await kv.put("ticket:old", JSON.stringify({ ws: WS, scwId: "s" }));
  let t = 1_000_000; const s = fakeSql(); const store = new SqlStore(s.sql, fakeR2(), s.transactionSync, kv, () => t);
  store.setMeta("started", String(t));
  await store.putTicket("new", { ws: WS, scwId: "s" }, 900);
  assert.equal((await store.getTicket("new")).scwId, "s");
  assert.equal((await store.getTicket("old")).scwId, "s");
  t += 901_000; assert.equal(await store.getTicket("new"), null);
  t += OLD_TICKET_WINDOW_MS; assert.equal(await store.getTicket("old"), null);
});

test("upload link and artifact page work through the object", async () => {
  const { obj, call, send } = makeObject();
  await call("scw_create", { name: "Up", description: "d" });
  const scw = (await call("maxey0_get_workspace")).structuredContent.workspace.scws[0];
  const link = (await call("maxey0_ui_action", { action: "upload.ticket", payload: { scwId: scw.id } })).structuredContent.uploadUrl;
  const path = new URL(link).pathname;
  assert.equal((await send("page", path)).status, 200);
  const fd = new FormData(); fd.append("files", new File(["# hi"], "note.md", { type: "text/markdown" }));
  const up = await obj.fetch(new Request("https://x.test" + path, { method: "POST", headers: { [FORWARD_HEADER]: "page", [WS_HEADER]: WS }, body: fd }));
  assert.equal(up.status, 200);
  const files = (await call("maxey0_get_workspace")).structuredContent.workspace.scws[0].files;
  assert.deepEqual(files.map((f) => f.name), ["note.md"]);
  assert.equal((await send("page", "/a/nope")).status, 410);
});

test("an emoji on a row boundary survives the split", async () => {
  const s = fakeSql(); const store = new SqlStore(s.sql, fakeR2(), s.transactionSync);
  const w = await store.getWorkspace(WS); w.scws.push({ id: "e", name: "E", description: "", files: [], createdAt: "x" });
  const probe = JSON.stringify({ ...w, updatedAt: new Date(0).toISOString() });
  const lead = probe.indexOf('"description":""') + '"description":"'.length;
  w.scws[0].description = "a".repeat(DOC_PART_CHARS - 1 - lead) + "\u{1F600}" + "b".repeat(10);
  await store.putWorkspace(w);
  const json = JSON.stringify(w); assert.equal(json.charCodeAt(DOC_PART_CHARS - 1) & 0xfc00, 0xd800, "test puts the pair across the boundary");
  assert.equal((await store.getWorkspace(WS)).scws[0].description, w.scws[0].description);
});

test("if R2 fails to delete a body, the file still leaves the workspace", async () => {
  const { call, obj } = makeObject({ r2: fakeR2({ failDelete: true }) });
  await call("scw_create", { name: "Box", description: "d" });
  await call("scw_add_file", { scwId: "Box", name: "a.md", content: "x" });
  const box = (await call("maxey0_get_workspace")).structuredContent.workspace.scws[0];
  const r = await call("maxey0_ui_action", { action: "file.delete", payload: { scwId: box.id, fileId: box.files[0].id } });
  assert.ok(!r.isError, JSON.stringify(r).slice(0, 200));
  assert.equal((await call("maxey0_get_workspace")).structuredContent.workspace.scws[0].files.length, 0);
  assert.equal(obj.store.meta("orphan_bodies"), "1");
});

test("a key KV lists but can't read yet is counted, left unsettled, and still read through later", async () => {
  const kv = fakeKV(); await seedOldKV(kv);
  const realGet = kv.get; let hide = true; kv.get = async (k) => (hide && k === `file:${WS}:f2` ? null : realGet(k));
  const { obj } = makeObject({ kv }); obj.store.setMeta("ws", WS);
  while (!(await obj.store.backfillStep(WS))) {}
  assert.equal(obj.store.meta("backfill_missed"), "1"); assert.equal(obj.store.meta("backfill_copied"), "3");
  hide = false; assert.equal(await obj.store.getFile(WS, "f2"), "world");
});

test("a background copy that stopped is started again by the next request", async () => {
  const kv = fakeKV(); await seedOldKV(kv);
  const { call, alarms, clearAlarm } = makeObject({ kv });
  await call("maxey0_get_workspace"); assert.equal(alarms.length, 1);
  await call("maxey0_get_workspace"); assert.equal(alarms.length, 1, "no second alarm while one is pending");
  clearAlarm(); await call("maxey0_get_workspace"); assert.equal(alarms.length, 2, "re-armed");
});
