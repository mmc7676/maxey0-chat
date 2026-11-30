// Key rotation check. Step 1: node test/rotation.mjs issue   (worker running with the old key)
// Step 2: restart the worker with a new WORKSPACE_KEY, then: WORKSPACE_KEY=<new> OLD_KEY=<old> node test/rotation.mjs check
import { readFileSync, writeFileSync } from "node:fs";
import { BASE, KEY, ok, result, form, mcp, signIn } from "./lib.mjs";
const FILE = new URL("../.wrangler/rotation-test.json", import.meta.url);
const mode = process.argv[2];
if (mode === "issue") {
  const s = await signIn("https://claude.ai/api/mcp/auth_callback");
  ok(s.tok?.status === 200, "signed in with the old key");
  await mcp(s.tokBody.access_token, "tools/call", { name: "scw_create", arguments: { name: "before-rotation", description: "rotation test" } });
  writeFileSync(FILE, JSON.stringify({ at: s.tokBody.access_token, rt: s.tokBody.refresh_token, client: s.regBody.client_id }));
} else if (mode === "check") {
  const t = JSON.parse(readFileSync(FILE, "utf8"));
  const old = await mcp(t.at, "tools/list");
  ok(old.status === 401 && /workspace key changed/.test(old.headers.get("www-authenticate") || ""), "old access token is refused after the key changed", `got ${old.status} ${old.headers.get("www-authenticate")}`);
  const r = await fetch(`${BASE}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ grant_type: "refresh_token", refresh_token: t.rt, client_id: t.client }) });
  const rb = await r.json();
  ok(r.status === 400 && rb.error === "invalid_grant", "old refresh token is invalid_grant", `${r.status} ${JSON.stringify(rb)}`);
  const r2 = await fetch(`${BASE}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form({ grant_type: "refresh_token", refresh_token: t.rt, client_id: t.client }) });
  ok(r2.status === 400, "and stays refused (grant revoked)", `got ${r2.status}`);
  const oldKey = await signIn("https://claude.ai/api/mcp/auth_callback", { key: process.env.OLD_KEY });
  ok(oldKey.post.status === 401, "the old key no longer signs in", `got ${oldKey.post.status}`);
  const s = await signIn("https://claude.ai/api/mcp/auth_callback", { key: KEY });
  ok(s.tok?.status === 200, "the new key signs in");
  const ws = JSON.stringify(await (await mcp(s.tokBody.access_token, "tools/call", { name: "maxey0_get_workspace", arguments: {} })).json());
  ok(ws.includes("before-rotation") && ws.includes("ws-testlocal"), "same workspace and data after the key change (pinned WORKSPACE_ID)", ws.slice(0, 160));
} else { console.log("usage: node test/rotation.mjs issue|check"); process.exit(2); }
console.log(`\n${result.pass} passed, ${result.fail} failed`);
process.exit(result.fail ? 1 : 0);
