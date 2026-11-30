// End-to-end check of maxey0-mcp's OAuth against a running worker (wrangler dev by default).
// Usage (from server/): node test/e2e.mjs [base] ; env WORKSPACE_KEY must match the worker's (.dev.vars); EXPECT_LEGACY=off when LEGACY_KEY_URL is off.
import { readFileSync } from "node:fs";
import { BASE, KEY, LEGACY, ok, result, form, cookiesOf, rpc, mcp, signIn, nextIp } from "./lib.mjs";
const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

// 1. Discovery
const unauth = await mcp(null, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
const www = unauth.headers.get("www-authenticate") || "";
ok(unauth.status === 401, "unauthenticated POST /mcp is 401", `got ${unauth.status}`);
ok(/resource_metadata="[^"]*\/\.well-known\/oauth-protected-resource\/mcp"/.test(www), "401 names resource_metadata", www);
ok(/scope="maxey0"/.test(www), "401 asks for scope maxey0", www);
const prm = await (await fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`)).json();
ok(prm.resource === `${BASE}/mcp`, "protected resource is <origin>/mcp", JSON.stringify(prm));
ok(prm.authorization_servers?.[0] === BASE, "authorization server is this origin", JSON.stringify(prm.authorization_servers));
const asm = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
ok(asm.issuer === BASE, "issuer is this origin", asm.issuer);
ok(asm.registration_endpoint === `${BASE}/oauth/register`, "DCR endpoint advertised", asm.registration_endpoint);
ok((asm.code_challenge_methods_supported || []).includes("S256"), "S256 PKCE advertised");
ok((asm.token_endpoint_auth_methods_supported || []).includes("none"), "public clients (none) advertised");
ok(asm.client_id_metadata_document_supported === true, "CIMD advertised");
ok((asm.scopes_supported || []).includes("offline_access"), "offline_access advertised");

// 2. Registration policy
const evil = await signIn("https://evil.example/cb", { expectRegister: false });
ok(evil.reg.status === 400, "registration to another host is refused", `got ${evil.reg.status} ${JSON.stringify(evil.regBody)}`);
const mixed = await fetch(`${BASE}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "x", redirect_uris: ["https://claude.ai/api/mcp/auth_callback", "https://evil.example/cb"], token_endpoint_auth_method: "none" }) });
ok(mixed.status === 400, "registration mixing Claude and another host is refused", `got ${mixed.status}`);

// 3. Wrong key: no code issued
const bad = await signIn("https://claude.ai/api/mcp/auth_callback", { key: "wrong-key-wrong-key-123" });
ok(bad.page.status === 200 && bad.html.includes("claude.ai"), "consent page shows the redirect host");
ok(bad.post.status === 401 && !bad.loc, "wrong key gets 401 and no redirect", `got ${bad.post.status} ${bad.loc}`);
// Same handle still works after a wrong key (user goes back and retypes)
const retry = await fetch(`${BASE}/authorize`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", cookie: bad.cookie }, body: form({ handle: bad.handle, decision: "approve", key: KEY }) });
ok(retry.status === 302 && (retry.headers.get("location") || "").startsWith("https://claude.ai/api/mcp/auth_callback?"), "retyped key on the same page then succeeds", `got ${retry.status}`);
// Handle without its browser cookie is refused
const s2 = await signIn("https://claude.ai/api/mcp/auth_callback", { key: "wrong-key-wrong-key-456" });
const nocookie = await fetch(`${BASE}/authorize`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ handle: s2.handle, decision: "approve", key: KEY }) });
ok(nocookie.status === 400 && !nocookie.headers.get("location"), "consent form posted without the browser cookie is refused", `got ${nocookie.status}`);
// Deny sends access_denied back to the client
const s3 = await signIn("https://claude.ai/api/mcp/auth_callback", { key: "wrong-key-wrong-key-789" });
const deny = await fetch(`${BASE}/authorize`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", cookie: s3.cookie }, body: form({ handle: s3.handle, decision: "deny" }) });
ok(deny.status === 302 && /error=access_denied/.test(deny.headers.get("location") || ""), "Deny redirects with access_denied");
ok(s3.page.headers.get("x-frame-options") === "DENY" || /frame-ancestors 'none'/.test(s3.page.headers.get("content-security-policy") || ""), "consent page can't be framed");

// 4. Claude app flow (hosted callback)
const app = await signIn("https://claude.ai/api/mcp/auth_callback");
ok(app.post.status === 302 && app.cb?.searchParams.get("state") === app.state && app.cb?.searchParams.get("iss") === BASE, "Allow redirects to Claude with code, state and iss", app.loc);
ok(app.tok?.status === 200 && app.tokBody.access_token && app.tokBody.refresh_token, "code exchange returns access and refresh tokens", JSON.stringify(app.tokBody));
ok(String(app.tokBody?.scope || "").includes("maxey0"), "token carries scope maxey0", app.tokBody?.scope);
const AT = app.tokBody.access_token;
const init = await mcp(AT, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
const initBody = await init.json();
ok(init.status === 200 && initBody.result?.serverInfo?.version === VERSION, "initialize with token works", JSON.stringify(initBody).slice(0, 200));
const tl = await (await mcp(AT, "tools/list")).json();
ok(Array.isArray(tl.result?.tools) && tl.result.tools.length >= 13, `tools/list returns ${tl.result?.tools?.length} tools`);
const created = await (await mcp(AT, "tools/call", { name: "scw_create", arguments: { name: "oauth-test", description: "e2e" } })).json();
const ws = await (await mcp(AT, "tools/call", { name: "maxey0_get_workspace", arguments: {} })).json();
const wsJson = JSON.stringify(ws);
ok(!created.result?.isError && wsJson.includes("oauth-test") && wsJson.includes("ws-testlocal"), "write then read through OAuth hits WORKSPACE_ID", wsJson.slice(0, 160));
const badTok = await mcp(AT + "x", "tools/list");
ok(badTok.status === 401, "a wrong token is 401", `got ${badTok.status}`);
const other = await fetch(`${BASE}/mcp/anything`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${AT}` }, body: rpc("tools/list") });
ok(other.status === 404 || (LEGACY === "on" && other.status === 404), "a valid token does not open /mcp/<other>", `got ${other.status}`);

// 5. Refresh rotation
const r1 = await fetch(`${BASE}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ grant_type: "refresh_token", refresh_token: app.tokBody.refresh_token, client_id: app.regBody.client_id }) });
const r1b = await r1.json();
ok(r1.status === 200 && r1b.access_token && r1b.refresh_token && r1b.refresh_token !== app.tokBody.refresh_token, "refresh returns a new access token and a rotated refresh token");
ok((await mcp(r1b.access_token, "tools/list")).status === 200, "refreshed access token works");
const r2 = await fetch(`${BASE}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ grant_type: "refresh_token", refresh_token: r1b.refresh_token, client_id: app.regBody.client_id }) });
await r2.json();
const reuse = await fetch(`${BASE}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ grant_type: "refresh_token", refresh_token: app.tokBody.refresh_token, client_id: app.regBody.client_id }) });
const reuseB = await reuse.json();
ok(reuse.status === 400 && reuseB.error === "invalid_grant", "a refresh token two rotations old is invalid_grant", `${reuse.status} ${JSON.stringify(reuseB)}`);
const replay = await fetch(`${BASE}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ grant_type: "authorization_code", code: app.cb.searchParams.get("code"), redirect_uri: "https://claude.ai/api/mcp/auth_callback", client_id: app.regBody.client_id, code_verifier: app.verifier }) });
ok(replay.status === 400, "an authorization code works only once", `got ${replay.status}`);

// 6. Claude Code style (loopback) flow
const cc = await signIn("http://localhost:3118/callback", { clientName: "Claude Code" });
ok(cc.html?.includes("app on this computer"), "loopback consent shows the local-app warning");
ok(cc.tok?.status === 200 && cc.tokBody.access_token, "loopback client gets tokens");

// 7. Legacy route and unchanged routes
const legacy = await fetch(`${BASE}/mcp/${KEY}`, { method: "POST", headers: { "content-type": "application/json" }, body: rpc("tools/list") });
if (LEGACY === "on") ok(legacy.status === 200, "legacy /mcp/<KEY> works while LEGACY_KEY_URL is on", `got ${legacy.status}`);
else ok(legacy.status === 401, "legacy /mcp/<KEY> is 401 when LEGACY_KEY_URL is off", `got ${legacy.status}`);
const legacyWrong = await fetch(`${BASE}/mcp/not-the-key-000000`, { method: "POST", headers: { "content-type": "application/json" }, body: rpc("tools/list") });
ok(legacyWrong.status === 404 || legacyWrong.status === 401, "a wrong legacy key is refused", `got ${legacyWrong.status}`);
ok((await fetch(`${BASE}/health`)).status === 200, "/health unchanged");
ok((await fetch(`${BASE}/u/nope`)).status === 410, "/u/<ticket> unchanged (expired ticket is 410)");
ok((await fetch(`${BASE}/a/nope`)).status === 410, "/a/<ticket> unchanged (expired ticket is 410)");
const pre = await fetch(`${BASE}/mcp`, { method: "OPTIONS" });
ok(pre.status === 204 && pre.headers.get("access-control-allow-headers")?.includes("authorization"), "CORS preflight on /mcp allows authorization");

// 8. Review fixes
nextIp();
const dbl = await fetch(`${BASE}//mcp/${KEY}`, { method: "POST", headers: { "content-type": "application/json" }, body: rpc("tools/list") });
if (LEGACY === "on") ok(dbl.status === 200, "//mcp/<KEY> acts like the legacy route while it is on", `got ${dbl.status}`);
else ok(dbl.status === 404, "//mcp/<KEY> is 404 when LEGACY_KEY_URL is off (no bypass)", `got ${dbl.status}`);
const csp = app.page.headers.get("content-security-policy") || "";
ok(csp.includes("default-src 'none'") && csp.includes("frame-ancestors 'none'"), "consent page sends a strict CSP", csp);
// An error must never send the browser to a redirect URI this server doesn't allow.
const evilQ = new URLSearchParams({ response_type: "code", client_id: app.regBody.client_id, redirect_uri: "https://evil.example/cb", code_challenge: "x".repeat(43), code_challenge_method: "S256", state: "s", scope: "maxey0" });
const evilA = await fetch(`${BASE}/authorize?${evilQ}`, { redirect: "manual" });
ok(!(evilA.headers.get("location") || "").startsWith("https://evil.example"), "an authorize error is not redirected to another host", `got ${evilA.status} ${evilA.headers.get("location")}`);
const unk = await fetch(`${BASE}/authorize?${new URLSearchParams({ response_type: "code", client_id: "nope", redirect_uri: "https://evil.example/cb", state: "s" })}`, { redirect: "manual" });
ok(!(unk.headers.get("location") || "").startsWith("https://evil.example"), "an unknown client is not redirected anywhere", `got ${unk.status} ${unk.headers.get("location")}`);
// Bearer in the query string is not accepted.
const qtok = await fetch(`${BASE}/mcp?access_token=${encodeURIComponent(AT)}`, { method: "POST", headers: { "content-type": "application/json" }, body: rpc("tools/list") });
ok(qtok.status === 401, "a token in the URL is not accepted", `got ${qtok.status}`);
// Rate limit: 5 sign-in tries a minute per address; the 6th is 429 even with the right key.
const rl = [];
const first = await signIn("https://claude.ai/api/mcp/auth_callback", { key: "wrong-key-rate-000000" });
rl.push(first.post.status);
for (let i = 0; i < 4; i++) rl.push((await signIn("https://claude.ai/api/mcp/auth_callback", { key: "wrong-key-rate-000000", sameIp: true })).post.status);
const sixth = await signIn("https://claude.ai/api/mcp/auth_callback", { sameIp: true });
ok(rl.every((x) => x === 401), "five wrong keys from one address each get 401", rl.join(","));
ok(sixth.post.status === 429 && !sixth.loc, "the sixth try from that address is 429, even with the right key", `got ${sixth.post.status}`);
const fresh = await signIn("https://claude.ai/api/mcp/auth_callback");
ok(fresh.tok?.status === 200, "another address can still sign in", `got ${fresh.post.status}`);

// 9. Storage (0.6.0): the Durable Object and R2 behind the same token
nextIp();
const st = await signIn("https://claude.ai/api/mcp/auth_callback");
const T = st.tokBody.access_token;
const callT = async (name, args) => (await (await mcp(T, "tools/call", { name, arguments: args })).json()).result;
const box = (await callT("scw_create", { name: `store-${Date.now()}`, description: "e2e storage" })).structuredContent.scw;
const big = "x".repeat(3 * 1024 * 1024);
const addBig = await callT("scw_add_file", { scwId: box.id, name: "big.txt", content: big });
ok(!addBig.isError, "a 3 MB file is stored", JSON.stringify(addBig).slice(0, 200));
const readBig = await callT("scw_read_file", { scwId: box.id, fileId: "big.txt" });
ok(!readBig.isError && readBig.content[0].text.startsWith("xxxx"), "and reads back", JSON.stringify(readBig).slice(0, 200));
await Promise.all(Array.from({ length: 8 }, (_, i) => callT("scw_add_file", { scwId: box.id, name: `p${i}.md`, content: `parallel ${i}` })));
const after = (await callT("maxey0_get_workspace", {})).structuredContent.workspace.scws.find((x) => x.id === box.id);
const mode = (await (await fetch(`${BASE}/health`)).json()).storage?.mode ?? "kv";
if (mode === "do") ok(after?.files.length === 9, "eight parallel writes all land (no lost write)", `got ${after?.files.length}`);
else console.log(`note STORAGE "kv" keeps 0.5.0's KV store, where parallel writes can overwrite each other (${after?.files.length} of 9 files landed); the no-lost-write check runs in "do" mode`);
if (process.env.SEEDED === "1") {
  // test/seed-old-kv.sh put a 0.4.0 workspace into the local KV before the worker started.
  const old = (await callT("maxey0_get_workspace", {})).structuredContent.workspace.scws.find((x) => x.name === "Old (0.4.0)");
  ok(!!old, "the 0.4.0 workspace in KV was brought over");
  const f = old && (await callT("scw_read_file", { scwId: old.id, fileId: "a.md" }));
  ok(f?.content?.[0]?.text === "hello from 0.4.0", "and its file reads back", JSON.stringify(f).slice(0, 200));
}

console.log(`\n${result.pass} passed, ${result.fail} failed`);
process.exit(result.fail ? 1 : 0);
