// Cloudflare Workers entry point. MCP at POST /mcp takes OAuth bearer tokens (sign-in at /authorize).
// The old key-in-URL route, POST /mcp/<WORKSPACE_KEY>, answers only while LEGACY_KEY_URL is "on".
// Storage (0.6.0): every request that reads or writes the workspace is forwarded, once signed in, to the
// workspace's Durable Object (src/workspace-object.ts), which keeps the document in SQLite and file bodies in R2.
// STORAGE = "kv" serves from the 0.4.0 KV store instead (as 0.5.0 did). It exists because Cloudflare can't roll a
// Worker back past the deploy that creates the Durable Object class: deploy once with "kv", then switch to "do".
import { OAuthProvider, OAuthError, insufficientScope } from "@cloudflare/workers-oauth-provider";
import type { OAuthHelpers, OAuthResourceAuth } from "@cloudflare/workers-oauth-provider";
import { handleMcpPost, handleRequest, workspaceIdFor } from "./core";
import { KVStore } from "./store";
import type { Store } from "./store";
import { WorkspaceObject, FORWARD_HEADER, WS_HEADER } from "./workspace-object";
import { authorize, keyFingerprint, keyMatches, redirectUriAllowed, SCOPE } from "./auth";
import { allow } from "./limits";

export { WorkspaceObject };

export interface Env {
  /** The workspace's Durable Object (SQLite). */
  WORKSPACE_DO: DurableObjectNamespace;
  /** File bodies, used by the Durable Object. */
  FILES: R2Bucket;
  /** The 0.4.0 store. Read only, by the Durable Object, to bring the old data over. */
  MAXEY0_KV?: KVNamespace;
  OAUTH_KV: KVNamespace;
  /** Secret. Typed on the sign-in page; also the legacy URL path while LEGACY_KEY_URL is "on". */
  WORKSPACE_KEY: string;
  /** The workspace this server serves. Unset: ws-<first 8 characters of WORKSPACE_KEY>, as before. */
  WORKSPACE_ID?: string;
  /** This server's public origin, e.g. https://maxey0-mcp.maxey0.workers.dev. The MCP resource is <PUBLIC_URL>/mcp. */
  PUBLIC_URL: string;
  /** "kv" serves from MAXEY0_KV (0.5.0 behavior, the way back); anything else uses the Durable Object. */
  STORAGE?: string;
  /** "on" keeps POST /mcp/<WORKSPACE_KEY> working; anything else turns it off. */
  LEGACY_KEY_URL?: string;
  /** Comma list of https hosts tokens may be sent to. Default: claude.ai,claude.com. */
  ALLOWED_REDIRECT_HOSTS?: string;
  /** "off" refuses loopback redirects (Claude Code, the vault script). Default on. */
  ALLOW_LOOPBACK_REDIRECTS?: string;
  /** Rate limits: key tries on the sign-in page and the legacy URL; unauthenticated pages and registrations. */
  SIGNIN_LIMIT?: RateLimit;
  PAGE_LIMIT?: RateLimit;
  /** Set by OAuthProvider for the default handler. */
  OAUTH_PROVIDER: OAuthHelpers;
}

const DAY = 86400;
const wsIdOf = (env: Env) => env.WORKSPACE_ID || workspaceIdFor(env.WORKSPACE_KEY);
/** For routes that never touch storage (CORS preflight). Any use is a bug, so it throws. */
const NO_STORE = new Proxy({}, { get: () => () => { throw new Error("storage used on a route that has none"); } }) as Store;

/** Hands a request that has passed sign-in (or needs none) to the workspace's Durable Object,
 *  or, with STORAGE = "kv", serves it from the 0.4.0 KV store exactly as 0.5.0 did. */
function forward(req: Request, env: Env, kind: "mcp" | "page" | "legacy"): Promise<Response> {
  const ws = wsIdOf(env);
  if (env.STORAGE === "kv") {
    if (!env.MAXEY0_KV) return Promise.resolve(new Response('STORAGE is "kv" but MAXEY0_KV is not bound.', { status: 500 }));
    const store = new KVStore(env.MAXEY0_KV);
    if (kind === "mcp") { const u = new URL(req.url); return handleMcpPost(req, store, ws, `${u.protocol}//${u.host}`); }
    return handleRequest(req, store, { workspaceKey: env.WORKSPACE_KEY, workspaceId: ws });
  }
  const inner = new Request(req);
  inner.headers.set(FORWARD_HEADER, kind === "page" ? "page" : "mcp");
  inner.headers.set(WS_HEADER, ws);
  inner.headers.delete("authorization"); // the object needs no token
  return env.WORKSPACE_DO.get(env.WORKSPACE_DO.idFromName(ws)).fetch(inner);
}

/** Lowercase scheme and host, no trailing slash: the spelling the provider requires for issuer and resource. */
export function canonicalOrigin(publicUrl: string): string {
  const u = new URL(publicUrl);
  return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}`;
}

let fp: { key: string; value: string } | null = null;
async function currentFingerprint(env: Env): Promise<string> {
  if (fp?.key !== env.WORKSPACE_KEY) fp = { key: env.WORKSPACE_KEY, value: await keyFingerprint(env.WORKSPACE_KEY) };
  return fp.value;
}

const mcpApi = {
  async fetch(req: Request, env: Env, execCtx: ExecutionContext): Promise<Response> {
    const ctx = execCtx as ExecutionContext & { auth?: OAuthResourceAuth; props?: { kg?: string } };
    const url = new URL(req.url);
    if (url.pathname !== "/mcp") return new Response("Not found", { status: 404 });
    if (ctx.props?.kg !== (await currentFingerprint(env))) {
      // Signed in with a workspace key that has since been changed.
      const prm = `${canonicalOrigin(env.PUBLIC_URL)}/.well-known/oauth-protected-resource/mcp`;
      return new Response("Sign in again: the workspace key changed.", { status: 401, headers: { "WWW-Authenticate": `Bearer error="invalid_token", error_description="workspace key changed", resource_metadata="${prm}", scope="${SCOPE}"` } });
    }
    if (!ctx.auth || !ctx.auth.scope.includes(SCOPE)) return insufficientScope(ctx.auth as OAuthResourceAuth, [SCOPE]);
    return forward(req, env, "mcp");
  },
};

const pages = {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/authorize") return authorize(req, env);
    // MCP is served only by the token-checked handler or the legacy route, never from here (e.g. //mcp/<key>).
    if (url.pathname.split("/").filter(Boolean)[0] === "mcp") return new Response("Not found", { status: 404 });
    // Upload links (/u/…), artifact pages (/a/…) and health (/, /health) are unchanged.
    return forward(req, env, "page");
  },
};

let cached: { key: string; provider: OAuthProvider<Env> } | null = null;

function providerFor(env: Env): OAuthProvider<Env> {
  const origin = canonicalOrigin(env.PUBLIC_URL);
  const key = [origin, env.ALLOWED_REDIRECT_HOSTS ?? "", env.ALLOW_LOOPBACK_REDIRECTS ?? ""].join("|");
  if (cached?.key === key) return cached.provider;
  const provider = new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: mcpApi,
    defaultHandler: pages,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: [SCOPE, "offline_access"],
    requiredScopes: [SCOPE],
    resourceMetadata: {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      resource_name: "Maxey0 SCWs",
    },
    accessTokenTTL: 3600,
    refreshTokenIdleTTL: 30 * DAY,
    // Refuse registrations that could only send tokens somewhere other than Claude or this computer.
    // A grant signed in with an older WORKSPACE_KEY can't be used or refreshed; invalid_grant also revokes it.
    tokenExchangeCallback: async ({ props }) => {
      if (props?.kg !== (await currentFingerprint(env))) throw new OAuthError("invalid_grant", { description: "The workspace key changed. Sign in again." });
    },
    clientRegistrationCallback: async ({ clientMetadata, request }) => {
      if (!(await allow(env.PAGE_LIMIT, request, "register"))) return { code: "temporarily_unavailable", description: "Too many registrations. Wait a minute." };
      const uris = Array.isArray(clientMetadata.redirect_uris) ? clientMetadata.redirect_uris : [];
      const ok = uris.length > 0 && uris.every((u) => typeof u === "string" && redirectUriAllowed(u, env));
      return ok ? undefined : { code: "invalid_redirect_uri", description: "This server only issues tokens to Claude or to an app on this computer." };
    },
  });
  cached = { key, provider };
  return provider;
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] === "mcp" && req.method === "OPTIONS") return handleRequest(req, NO_STORE, { workspaceKey: env.WORKSPACE_KEY });
    if (parts[0] === "mcp" && parts.length >= 2 && env.LEGACY_KEY_URL === "on") {
      if (!(await keyMatches(parts[1], env.WORKSPACE_KEY))) {
        await allow(env.SIGNIN_LIMIT, req, "signin");
        return new Response("Not found", { status: 404 });
      }
      return forward(req, env, "legacy");
    }
    return providerFor(env).fetch(req, env, ctx);
  },
};
