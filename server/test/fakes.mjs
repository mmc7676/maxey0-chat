// In-memory stand-ins for Cloudflare's Durable Object SQLite (node:sqlite), R2 and KV, shared by the tests.
import { DatabaseSync } from "node:sqlite";
import { MemoryKV } from "../build/node.mjs";

const tick = (ms) => new Promise((r) => setTimeout(r, ms));

export function fakeSql() {
  const db = new DatabaseSync(":memory:");
  const sql = { exec(q, ...b) { const st = db.prepare(q); const rows = /^\s*(SELECT|WITH)/i.test(q) ? st.all(...b) : (st.run(...b), []); return { toArray: () => rows }; } };
  const transactionSync = (fn) => { db.exec("BEGIN"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } };
  return { db, sql, transactionSync };
}
export function fakeR2({ delay = 0, failDelete = false } = {}) {
  const m = new Map(); const ops = { get: 0, put: 0, delete: 0 };
  return { m, ops,
    async get(k) { ops.get++; await tick(delay); return m.has(k) ? { text: async () => m.get(k) } : null; },
    async put(k, v) { ops.put++; await tick(delay); m.set(k, v); },
    async delete(k) { ops.delete++; await tick(delay); if (failDelete) throw new Error("R2 unavailable"); m.delete(k); } };
}
/** MemoryKV plus list() with a cursor, as Cloudflare KV has. Counts reads. */
export function fakeKV() {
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
