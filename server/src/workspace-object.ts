// WorkspaceObject: one SQLite-backed Durable Object per workspace (0.6.0). The worker signs the caller in,
// then forwards the request here. Requests run one at a time, so two tool calls can't read the same
// workspace document and overwrite each other's change (KV, the 0.4.0 store, could lose a write that way).
// The first request also starts a background step (an alarm) that copies the rest of KV over.
import { handleMcpPost, handleRequest, SERVER_INFO } from "./core";
import { SqlStore } from "./sql-store";
import type { BlobLike, OldKV, SqlLike } from "./sql-store";

/** Set by the worker on every forwarded request. The object is reachable only through the worker's binding. */
export const FORWARD_HEADER = "x-maxey0-forward"; // "mcp": an authenticated MCP POST; "page": an upload link, artifact page or health
export const WS_HEADER = "x-maxey0-ws";
/** Delay between background copy steps. */
export const BACKFILL_DELAY_MS = 2000;

export interface ObjectEnv { FILES: BlobLike; MAXEY0_KV?: OldKV; WORKSPACE_KEY: string }

/** The parts of DurableObjectState used here. */
export interface ObjectState {
  storage: {
    sql: SqlLike;
    transactionSync<T>(fn: () => T): T;
    getAlarm(): Promise<number | null>;
    setAlarm(when: number): Promise<void>;
  };
}

export class WorkspaceObject {
  readonly store: SqlStore;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private state: ObjectState, private env: ObjectEnv) {
    this.store = new SqlStore(state.storage.sql, env.FILES, (fn) => state.storage.transactionSync(fn), env.MAXEY0_KV);
  }

  /** Runs fn after every earlier request and background step has finished. */
  serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.catch(() => undefined);
    return run;
  }

  async fetch(req: Request): Promise<Response> {
    const kind = req.headers.get(FORWARD_HEADER);
    const ws = req.headers.get(WS_HEADER);
    if (!ws || (kind !== "mcp" && kind !== "page")) return new Response("Not found", { status: 404 });
    const bound = this.store.meta("ws");
    if (bound === null) {
      this.store.setMeta("ws", ws);
      this.store.setMeta("started", String(Date.now()));
      if (this.env.MAXEY0_KV) await this.state.storage.setAlarm(Date.now() + BACKFILL_DELAY_MS);
    } else if (bound !== ws) {
      return new Response("This storage object belongs to another workspace.", { status: 500 });
    } else if (this.env.MAXEY0_KV && this.store.meta("backfill") !== "done" && (await this.state.storage.getAlarm()) === null) {
      // The background copy stopped (Cloudflare gives up on an alarm that keeps failing): start it again.
      await this.state.storage.setAlarm(Date.now() + BACKFILL_DELAY_MS);
    }
    const url = new URL(req.url);
    if (kind === "page" && (url.pathname === "/" || url.pathname === "/health")) {
      // Health, plus where the move from KV stands, so it can be checked from a browser.
      return this.serial(async () => {
        const move = !this.env.MAXEY0_KV ? "none" : this.store.meta("backfill") === "done" ? "done" : "copying";
        const storage = { mode: "do", move, files: this.store.fileCount(ws), missed: Number(this.store.meta("backfill_missed") ?? "0") };
        return Response.json({ ok: true, server: SERVER_INFO, storage }, { headers: { "content-type": "application/json; charset=utf-8" } });
      });
    }
    return this.serial(() => kind === "mcp"
      ? handleMcpPost(req, this.store, ws, `${url.protocol}//${url.host}`)
      : handleRequest(req, this.store, { workspaceKey: this.env.WORKSPACE_KEY, workspaceId: ws }));
  }

  /** One background step: copies a page of the old KV files, then schedules the next until none are left. */
  async alarm(): Promise<void> {
    const ws = this.store.meta("ws");
    if (!ws) return;
    const done = await this.serial(() => this.store.backfillStep(ws));
    if (!done) await this.state.storage.setAlarm(Date.now() + BACKFILL_DELAY_MS);
  }
}
