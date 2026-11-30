// Storage for Maxey0 workspaces. One workspace = one JSON document plus one record per file.
// Cloudflare (0.6.0): SqlStore (src/sql-store.ts) inside the workspace's Durable Object, file bodies in R2.
// KVStore over a KV namespace was the 0.4.0 store; it still serves the tests and the local Node runner (MemoryKV).
import type { ArtifactMeta } from "./artifacts";

export interface ScwFile { id: string; name: string; mime: string; size: number; encoding: "text" | "base64"; region: "reference" | "durable"; addedBy: "dashboard" | "upload-link" | "claude" | "agent"; addedAt: string }
export interface Scw { id: string; name: string; description: string; files: ScwFile[]; createdAt: string }
export interface Agent { id: string; name: string; role: string; instructions: string; scwIds: string[] }
export interface Loop { id: string; name: string; agentIds: string[]; maxIterations: number; until: string }
export interface Gate { id: string; scwId: string; rule: string; mode: "allow" | "deny" | "ask" }
export interface Plan { id: string; goal: string; scwIds: string[]; agentIds: string[]; loopIds: string[]; gateIds: string[]; status: "submitted" | "running" | "done" | "failed"; createdAt: string; runLog: { at: string; status: string; summary: string }[] }
export interface ScwEvent { at: string; kind: "read" | "write" | "denied"; agent: string | null; scw: string; detail: string }
export interface Workspace { id: string; scws: Scw[]; agents: Agent[]; loops: Loop[]; gates: Gate[]; plans: Plan[]; events?: ScwEvent[]; artifacts?: ArtifactMeta[]; slots?: string[]; runs?: RunRecord[]; updatedAt: string }

/** A workflow run sent from the Maxey0 app with Monitor on. Claude reports progress into it
 *  (maxey0_run_update); the app shows it and writes control requests that Claude reads at each step. */
export interface RunStep { id: string; scw: string; agent?: string; task?: string; skills?: string[]; after?: string[]; status?: string; result?: string; effort?: string }
export interface RunRecord {
  id: string; title: string; createdAt: string; updatedAt: string; done: boolean;
  scws: { id: string; name: string; parent: string | null; desc?: string; files?: { name: string; chars?: number }[] }[];
  agents: { name: string; role?: string }[];
  steps: RunStep[];
  control: { paused: boolean; skip: string[]; notes: { stepId: string | null; text: string; at: string }[] };
  log: { at: string; text: string }[];
}

/** A short-lived capability: an upload link for one SCW, or a read-only view of one artifact version. */
export interface Ticket { ws: string; scwId: string; artifactId?: string; version?: number }

export interface Store {
  getWorkspace(ws: string): Promise<Workspace>;
  putWorkspace(w: Workspace): Promise<void>;
  getFile(ws: string, fileId: string): Promise<string | null>;
  putFile(ws: string, fileId: string, data: string): Promise<void>;
  deleteFile(ws: string, fileId: string): Promise<void>;
  putTicket(ticket: string, value: Ticket, ttlSeconds: number): Promise<void>;
  getTicket(ticket: string): Promise<Ticket | null>;
}

export const emptyWorkspace = (id: string): Workspace => ({ id, scws: [], agents: [], loops: [], gates: [], plans: [], events: [], updatedAt: new Date().toISOString() });

/** Minimal KV interface (matches Cloudflare's KVNamespace). */
export interface KVLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export class KVStore implements Store {
  constructor(private kv: KVLike) {}
  async getWorkspace(ws: string) { const v = await this.kv.get(`ws:${ws}`); return v ? (JSON.parse(v) as Workspace) : emptyWorkspace(ws); }
  async putWorkspace(w: Workspace) { w.updatedAt = new Date().toISOString(); await this.kv.put(`ws:${w.id}`, JSON.stringify(w)); }
  getFile(ws: string, id: string) { return this.kv.get(`file:${ws}:${id}`); }
  putFile(ws: string, id: string, data: string) { return this.kv.put(`file:${ws}:${id}`, data); }
  deleteFile(ws: string, id: string) { return this.kv.delete(`file:${ws}:${id}`); }
  putTicket(t: string, v: Ticket, ttl: number) { return this.kv.put(`ticket:${t}`, JSON.stringify(v), { expirationTtl: Math.max(60, ttl) }); }
  async getTicket(t: string) { const v = await this.kv.get(`ticket:${t}`); return v ? JSON.parse(v) : null; }
}

/** In-memory KV with TTL, used by tests and the local Node runner. */
export class MemoryKV implements KVLike {
  data = new Map<string, { v: string; exp?: number }>();
  async get(k: string) { const e = this.data.get(k); if (!e) return null; if (e.exp && Date.now() > e.exp) { this.data.delete(k); return null; } return e.v; }
  async put(k: string, v: string, o?: { expirationTtl?: number }) { this.data.set(k, { v, exp: o?.expirationTtl ? Date.now() + o.expirationTtl * 1000 : undefined }); }
  async delete(k: string) { this.data.delete(k); }
}
