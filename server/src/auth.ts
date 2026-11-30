// Sign-in for maxey0-mcp's OAuth: the owner types the workspace key on this server's own page,
// once per connected app, and the app gets short-lived tokens instead of a key in its URL.
import { AuthorizationError, CimdFetchError } from "@cloudflare/workers-oauth-provider";
import { allow } from "./limits";
import type { ConsentDescription, OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export const SCOPE = "maxey0";
export const OWNER = "owner";

export interface AuthEnv {
  WORKSPACE_KEY: string;
  SIGNIN_LIMIT?: RateLimit;
  PAGE_LIMIT?: RateLimit;
  ALLOWED_REDIRECT_HOSTS?: string;
  ALLOW_LOOPBACK_REDIRECTS?: string;
  OAUTH_PROVIDER: OAuthHelpers;
}

/** Hosts a token may be sent to: Claude's hosted callback by default. Loopback (Claude Code, the vault script) unless switched off. */
export function allowedHosts(env: Pick<AuthEnv, "ALLOWED_REDIRECT_HOSTS">): string[] {
  return (env.ALLOWED_REDIRECT_HOSTS ?? "claude.ai,claude.com").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** True when a redirect URI goes to an allowed host: https to a listed host, or http/https to loopback when allowed. */
export function redirectUriAllowed(uri: string, env: Pick<AuthEnv, "ALLOWED_REDIRECT_HOSTS" | "ALLOW_LOOPBACK_REDIRECTS">): boolean {
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  if (u.username || u.password || u.hash) return false;
  const host = u.hostname.toLowerCase();
  if (LOOPBACK.has(host)) return env.ALLOW_LOOPBACK_REDIRECTS !== "off" && (u.protocol === "http:" || u.protocol === "https:");
  return u.protocol === "https:" && allowedHosts(env).includes(host);
}

async function sha256(s: string): Promise<ArrayBuffer> { return crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)); }

/** A short fingerprint of WORKSPACE_KEY, stored in every grant. A new key makes every older grant and token stop working. */
export async function keyFingerprint(workspaceKey: string): Promise<string> {
  const h = new Uint8Array(await sha256(`maxey0-grant:${workspaceKey}`));
  return Array.from(h.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time check of a typed key against WORKSPACE_KEY (both hashed first, so lengths match). */
export async function keyMatches(typed: string, workspaceKey: string): Promise<boolean> {
  if (!workspaceKey || workspaceKey.length < 16 || typed.length === 0 || typed.length > 512) return false;
  const [a, b] = await Promise.all([sha256(typed), sha256(workspaceKey)]);
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
  if (typeof subtle.timingSafeEqual === "function") return subtle.timingSafeEqual(a, b);
  const x = new Uint8Array(a), y = new Uint8Array(b); let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const STYLE = `body{font-family:system-ui,sans-serif;background:#070a1a;color:#e8ebff;margin:0;padding:24px;display:flex;justify-content:center}main{max-width:480px;width:100%}h1{font-size:20px}.card{background:#11163a;border:1px solid #2a3170;border-radius:14px;padding:18px}p{color:#b8c0f0}strong{color:#e8ebff}.warn{color:#fbbf24}input[type=password]{width:100%;box-sizing:border-box;padding:12px;border-radius:10px;border:1px solid #2a3170;background:#070a1a;color:#e8ebff;font-size:16px}.row{display:flex;gap:10px;margin-top:14px}button{flex:1;padding:14px;border:0;border-radius:10px;font-size:16px}.ok{background:#4f6cff;color:#fff}.no{background:#273072;color:#e8ebff}`;

function html(status: number, title: string, body: string, headers = new Headers()): Response {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  // No form-action: after Allow the browser is redirected to Claude or a loopback app, which form-action would block.
  headers.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  headers.set("X-Frame-Options", "DENY");
  return new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${STYLE}</style></head><body><main><h1>${esc(title)}</h1><div class="card">${body}</div></main></body></html>`, { status, headers });
}

function consentPage(d: ConsentDescription, handle: string, headers: Headers): Response {
  const who = d.clientDomain ? `published by <strong>${esc(d.clientDomain)}</strong>` : "an app that registered itself (its name is not verified)";
  const local = d.redirectIsLoopback ? `<p class="warn"><strong>This sends access to an app on this computer.</strong> Continue only if you just started connecting from Claude Code or the vault script.</p>` : "";
  return html(200, "Connect to Maxey0 SCWs", `<p><strong>${esc(d.clientName)}</strong>, ${who}, asks to read and change your Maxey0 SCWs, agents, plans and artifacts.</p>
<p>Access will be sent to <strong>${esc(d.redirectHost)}</strong>.</p>${local}
<p class="warn">Only continue if you just pressed Connect yourself. Never type your key on a page someone sent you a link to.</p>
<form method="post"><input type="hidden" name="handle" value="${esc(handle)}">
<p>Type your Maxey0 workspace key to allow it.</p>
<input type="password" name="key" autocomplete="current-password" aria-label="Workspace key">
<div class="row"><button class="ok" name="decision" value="approve">Allow</button><button class="no" name="decision" value="deny">Deny</button></div></form>`, headers);
}

/** GET and POST /authorize. */
export async function authorize(req: Request, env: AuthEnv): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (req.method === "GET") {
      if (!(await allow(env.PAGE_LIMIT, req, "authorize"))) return html(429, "Too many tries", `<p>Wait a minute, then start connecting again from Claude.</p>`);
      const request = await oauth.parseAuthRequest(req);
      const details = await oauth.describeConsent(request);
      if (!redirectUriAllowed(details.redirectUri, env)) {
        return html(403, "Not allowed", `<p>This server only connects to Claude. It won't send access to <strong>${esc(details.redirectHost)}</strong>.</p>`);
      }
      const consent = await oauth.beginConsent(request);
      return consentPage(details, consent.handle, consent.headers);
    }
    if (req.method === "POST") {
      const form = await req.formData();
      const handle = String(form.get("handle") ?? "");
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(req, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      // A key is checked only on a form this browser opened, and only a few times a minute per address.
      if (!/(?:^|;\s*)__Host-oauth-consent-/.test(req.headers.get("cookie") ?? "")) {
        return html(400, "Can't connect", `<p>This page expired or was opened in another browser. Start connecting again from Claude.</p>`);
      }
      if (!(await allow(env.SIGNIN_LIMIT, req, "signin"))) return html(429, "Too many tries", `<p>Wait a minute, then go back and try again.</p>`);
      if (!(await keyMatches(String(form.get("key") ?? ""), env.WORKSPACE_KEY))) {
        return html(401, "Key didn't match", `<p>Nothing was allowed. Go back, type the workspace key again, and press Allow.</p>`);
      }
      const approved = await oauth.approveConsent(req, handle, { scope: [SCOPE, "offline_access"] });
      if (!redirectUriAllowed(approved.request.redirectUri, env)) {
        return html(403, "Not allowed", `<p>This server only connects to Claude.</p>`);
      }
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: OWNER,
        metadata: { connectedAt: new Date().toISOString() },
        scope: [SCOPE, "offline_access"],
        props: { owner: OWNER, kg: await keyFingerprint(env.WORKSPACE_KEY) },
      });
      approved.headers.set("Location", redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    }
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo && error.redirectUri && redirectUriAllowed(error.redirectUri, env)) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError) return html(400, "Can't connect", `<p>${esc(error.description ?? "This sign-in request isn't valid. Start connecting again from Claude.")}</p>`);
    if (error instanceof CimdFetchError) return html(400, "Can't connect", `<p>This app could not be verified. Start connecting again from Claude.</p>`);
    throw error;
  }
}
