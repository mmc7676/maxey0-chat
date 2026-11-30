// The workspace store inside a Durable Object (0.6.0): the workspace document and tickets in the
// object's SQLite database, file bodies in R2. KV, the 0.4.0 store, is read through the first time a
// key is asked for and copied over by WorkspaceObject's background step. A key is "settled" once this
// store has copied, overwritten or deleted it; settled keys are never read from KV again, so a file
// deleted here can't come back from the old copy.
// No Cloudflare imports: the interfaces below are the parts of SqlStorage, R2Bucket and KVNamespace
// this uses, so the tests can run it on node:sqlite and in-memory fakes.
import { emptyWorkspace } from "./store";
import type { Store, Ticket, Workspace } from "./store";

export interface SqlLike { exec(query: string, ...bindings: (string | number | null)[]): { toArray(): Record<string, unknown>[] } }
export interface BlobLike {
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  put(key: string, value: string): Promise<unknown>;
  delete(key: string): Promise<unknown>;
}
export interface OldKV {
  get(key: string): Promise<string | null>;
  list(opts: { prefix: string; cursor?: string; limit?: number }): Promise<{ keys: { name: string }[]; list_complete: boolean; cursor?: string }>;
}

/** Characters per row of the workspace document. 256K characters is at most 1 MB of UTF-8, under the 2 MB row limit. */
export const DOC_PART_CHARS = 262144;
/** How long after the first request tickets issued by the 0.4.0 worker (in KV) are still honored. Tickets live 15 minutes at most. */
export const OLD_TICKET_WINDOW_MS = 3600_000;

export const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS doc (ws TEXT NOT NULL, part INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (ws, part))",
  "CREATE TABLE IF NOT EXISTS files (ws TEXT NOT NULL, id TEXT NOT NULL, size INTEGER NOT NULL, at TEXT NOT NULL, PRIMARY KEY (ws, id))",
  "CREATE TABLE IF NOT EXISTS tickets (t TEXT PRIMARY KEY, v TEXT NOT NULL, exp INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS settled (k TEXT PRIMARY KEY)",
];

const wsKey = (ws: string) => `ws:${ws}`;
const fileKey = (ws: string, id: string) => `file:${ws}:${id}`;
/** R2 object name for a file body. Workspace and file ids are server-made, but encode them anyway so a "/" can't change the path. */
export const blobName = (ws: string, id: string) => `ws/${encodeURIComponent(ws)}/${encodeURIComponent(id)}`;

export class SqlStore implements Store {
  constructor(
    private sql: SqlLike,
    private blobs: BlobLike,
    private tx: <T>(fn: () => T) => T,
    private kv?: OldKV,
    private now: () => number = Date.now,
  ) {
    for (const q of SCHEMA) this.sql.exec(q);
  }

  // --- bookkeeping -------------------------------------------------------------------------------
  meta(k: string): string | null {
    const r = this.sql.exec("SELECT v FROM meta WHERE k = ?", k).toArray()[0];
    return r ? String(r.v) : null;
  }
  setMeta(k: string, v: string) { this.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v); }
  isSettled(k: string) { return this.sql.exec("SELECT 1 AS x FROM settled WHERE k = ?", k).toArray().length > 0; }
  settle(k: string) { this.sql.exec("INSERT OR IGNORE INTO settled (k) VALUES (?)", k); }
  hasFile(ws: string, id: string) { return this.sql.exec("SELECT 1 AS x FROM files WHERE ws = ? AND id = ?", ws, id).toArray().length > 0; }

  // --- workspace document ------------------------------------------------------------------------
  private readDoc(ws: string): string | null {
    const rows = this.sql.exec("SELECT body FROM doc WHERE ws = ? ORDER BY part", ws).toArray();
    return rows.length ? rows.map((r) => String(r.body)).join("") : null;
  }
  private writeDoc(ws: string, json: string) {
    const parts: string[] = [];
    for (let i = 0; i < json.length;) {
      let end = Math.min(i + DOC_PART_CHARS, json.length);
      // Never cut between the two halves of a surrogate pair (an emoji, say): SQLite would store each half as U+FFFD.
      if (end < json.length && (json.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--;
      parts.push(json.slice(i, end));
      i = end;
    }
    if (!parts.length) parts.push("");
    this.tx(() => {
      this.sql.exec("DELETE FROM doc WHERE ws = ? AND part >= ?", ws, parts.length);
      parts.forEach((p, i) => this.sql.exec("INSERT INTO doc (ws, part, body) VALUES (?, ?, ?) ON CONFLICT(ws, part) DO UPDATE SET body = excluded.body", ws, i, p));
      this.settle(wsKey(ws));
    });
  }

  async getWorkspace(ws: string): Promise<Workspace> {
    const here = this.readDoc(ws);
    if (here !== null) return JSON.parse(here) as Workspace;
    if (this.kv && !this.isSettled(wsKey(ws))) {
      const old = await this.kv.get(wsKey(ws));
      // Re-check: a write may have landed while KV answered (the object runs one request at a time, but be sure).
      const now = this.readDoc(ws);
      if (now !== null) return JSON.parse(now) as Workspace;
      if (old !== null) { this.writeDoc(ws, old); return JSON.parse(old) as Workspace; }
      this.settle(wsKey(ws));
    }
    return emptyWorkspace(ws);
  }

  async putWorkspace(w: Workspace) {
    w.updatedAt = new Date(this.now()).toISOString();
    this.writeDoc(w.id, JSON.stringify(w));
  }

  // --- files -------------------------------------------------------------------------------------
  async getFile(ws: string, id: string): Promise<string | null> {
    if (this.hasFile(ws, id)) {
      const o = await this.blobs.get(blobName(ws, id));
      return o ? o.text() : null;
    }
    if (!this.kv || this.isSettled(fileKey(ws, id))) return null;
    const old = await this.kv.get(fileKey(ws, id));
    if (old === null) return null;
    await this.copyIn(ws, id, old);
    return old;
  }

  /** Copies a 0.4.0 file into this store unless this store has already settled that key. Returns true if it copied. */
  async copyIn(ws: string, id: string, data: string): Promise<boolean> {
    if (this.hasFile(ws, id) || this.isSettled(fileKey(ws, id))) return false;
    await this.blobs.put(blobName(ws, id), data);
    this.recordFile(ws, id, data);
    return true;
  }

  private recordFile(ws: string, id: string, data: string) {
    const size = new TextEncoder().encode(data).length;
    this.tx(() => {
      this.sql.exec("INSERT INTO files (ws, id, size, at) VALUES (?, ?, ?, ?) ON CONFLICT(ws, id) DO UPDATE SET size = excluded.size, at = excluded.at", ws, id, size, new Date(this.now()).toISOString());
      this.settle(fileKey(ws, id));
    });
  }

  async putFile(ws: string, id: string, data: string) {
    // Body first: if R2 fails, no row points at a missing body.
    await this.blobs.put(blobName(ws, id), data);
    this.recordFile(ws, id, data);
  }

  async deleteFile(ws: string, id: string) {
    this.tx(() => {
      this.sql.exec("DELETE FROM files WHERE ws = ? AND id = ?", ws, id);
      this.settle(fileKey(ws, id));
    });
    // The file is gone once its row is. If R2 fails here, the body stays behind unreferenced, which is harmless;
    // throwing instead would stop the caller before it writes the workspace document without the file.
    try { await this.blobs.delete(blobName(ws, id)); } catch { this.setMeta("orphan_bodies", String(Number(this.meta("orphan_bodies") ?? "0") + 1)); }
  }

  // --- tickets -----------------------------------------------------------------------------------
  async putTicket(t: string, v: Ticket, ttl: number) {
    const now = this.now();
    this.sql.exec("DELETE FROM tickets WHERE exp <= ?", now);
    this.sql.exec("INSERT INTO tickets (t, v, exp) VALUES (?, ?, ?) ON CONFLICT(t) DO UPDATE SET v = excluded.v, exp = excluded.exp", t, JSON.stringify(v), now + Math.max(60, ttl) * 1000);
  }

  async getTicket(t: string): Promise<Ticket | null> {
    const r = this.sql.exec("SELECT v FROM tickets WHERE t = ? AND exp > ?", t, this.now()).toArray()[0];
    if (r) return JSON.parse(String(r.v)) as Ticket;
    // Links handed out by the 0.4.0 worker just before the switch still open for a while.
    const started = Number(this.meta("started") ?? "0");
    if (this.kv && started && this.now() - started < OLD_TICKET_WINDOW_MS) {
      const old = await this.kv.get(`ticket:${t}`);
      return old ? (JSON.parse(old) as Ticket) : null;
    }
    return null;
  }

  // --- copying the rest of KV over -----------------------------------------------------------------
  /** Copies up to `limit` of this workspace's 0.4.0 files from KV. Returns true when nothing is left. */
  /** Files and artifact bodies this object holds (each has its body in R2). */
  fileCount(ws: string): number {
    return Number(this.sql.exec("SELECT COUNT(*) AS n FROM files WHERE ws = ?", ws).toArray()[0]?.n ?? 0);
  }

  // 20 keys a step: 1 list, 20 KV reads and 20 R2 writes stay under the Free plan's 50 subrequests per invocation.
  async backfillStep(ws: string, limit = 20): Promise<boolean> {
    if (!this.kv) return true;
    if (this.meta("backfill") === "done") return true;
    await this.getWorkspace(ws); // brings the document over first
    const prefix = `file:${ws}:`;
    const cursor = this.meta("backfill_cursor") ?? undefined;
    const page = await this.kv.list({ prefix, cursor, limit });
    let copied = Number(this.meta("backfill_copied") ?? "0");
    let missed = Number(this.meta("backfill_missed") ?? "0");
    for (const k of page.keys) {
      const id = k.name.slice(prefix.length);
      if (this.hasFile(ws, id) || this.isSettled(k.name)) continue;
      const data = await this.kv.get(k.name);
      // Listed but not readable (KV can lag about a minute): left unsettled, so a later read still finds it in KV.
      if (data === null) { missed++; continue; }
      if (await this.copyIn(ws, id, data)) copied++;
    }
    this.setMeta("backfill_copied", String(copied));
    this.setMeta("backfill_missed", String(missed));
    if (page.list_complete || !page.cursor) {
      this.setMeta("backfill", "done");
      this.setMeta("backfill_done_at", new Date(this.now()).toISOString());
      return true;
    }
    this.setMeta("backfill_cursor", page.cursor);
    return false;
  }
}
