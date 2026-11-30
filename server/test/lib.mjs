// Shared helpers for the maxey0-mcp OAuth tests.
import { createHash, randomBytes } from "node:crypto";
export const BASE = (process.argv.slice(2).find((a) => /^https?:\/\//.test(a)) || "http://localhost:8787").replace(/\/$/, "");
export const KEY = process.env.WORKSPACE_KEY || "test-key-0123456789abcdef";
export const LEGACY = process.env.EXPECT_LEGACY || "on";
// Each test step acts as its own client address, so the per-address rate limits don't trip the other checks.
// Locally the header is taken as sent; on Cloudflare the edge sets it and a client can't choose it.
// A random prefix per run, so back-to-back runs don't share a limit window.
const NET = `10.${2 + Math.floor(Math.random() * 250)}`;
let ipn = 0;
export let IP = `${NET}.0.1`;
export const nextIp = () => (IP = `${NET}.${Math.floor(++ipn / 250)}.${(ipn % 250) + 1}`);
const realFetch = globalThis.fetch;
globalThis.fetch = (u, o = {}) => realFetch(u, { ...o, headers: { "cf-connecting-ip": IP, ...(o.headers || {}) } });

export const result = { pass: 0, fail: 0 };
export const ok = (cond, name, extra = "") => { if (cond) { result.pass++; console.log(`ok   ${name}`); } else { result.fail++; console.log(`FAIL ${name} ${extra}`); } };
export const b64u = (b) => Buffer.from(b).toString("base64url");
export const form = (o) => new URLSearchParams(o).toString();
export const cookiesOf = (res) => (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
export const rpc = (method, params = {}, id = 1) => JSON.stringify({ jsonrpc: "2.0", id, method, params });

export async function mcp(token, method, params) {
  return fetch(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: rpc(method, params) });
}

// Runs one sign-in as a client with this redirect URI. Returns tokens, or the failing response.
export async function signIn(redirectUri, { key = KEY, expectRegister = true, clientName = "Claude", sameIp = false } = {}) {
  if (!sameIp) nextIp();
  const reg = await fetch(`${BASE}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: clientName, redirect_uris: [redirectUri], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }) });
  const regBody = await reg.json().catch(() => ({}));
  if (!expectRegister) return { reg, regBody };
  const verifier = b64u(randomBytes(32));
  const challenge = b64u(createHash("sha256").update(verifier).digest());
  const state = b64u(randomBytes(12));
  const q = new URLSearchParams({ response_type: "code", client_id: regBody.client_id, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: "S256", state, scope: "maxey0 offline_access", resource: `${BASE}/mcp` });
  const page = await fetch(`${BASE}/authorize?${q}`, { redirect: "manual" });
  const html = await page.text();
  const handle = (html.match(/name="handle" value="([^"]+)"/) || [])[1];
  const cookie = cookiesOf(page);
  const post = await fetch(`${BASE}/authorize`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: form({ handle, decision: "approve", key }) });
  const loc = post.headers.get("location") || "";
  const out = { reg, regBody, page, html, handle, cookie, post, loc, verifier, state };
  if (post.status !== 302 || !loc.startsWith(redirectUri)) return out;
  const cb = new URL(loc);
  const tok = await fetch(`${BASE}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ grant_type: "authorization_code", code: cb.searchParams.get("code"), redirect_uri: redirectUri, client_id: regBody.client_id, code_verifier: verifier, resource: `${BASE}/mcp` }) });
  return { ...out, cb, tok, tokBody: await tok.json() };
}

