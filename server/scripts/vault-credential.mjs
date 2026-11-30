// Signs Claude0's Managed Agents vault in to maxey0-mcp with OAuth, then stores the tokens in the vault.
// The tokens go straight from this server to the Claude API and are never printed.
//
//   node scripts/vault-credential.mjs --vault vlt_...            (needs ANTHROPIC_API_KEY in this terminal)
//   node scripts/vault-credential.mjs --dry-run                  (signs in, prints the credential with tokens hidden)
// Options: --server https://maxey0-mcp.maxey0.workers.dev  --no-open
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const flag = (name) => args.includes(name);
const SERVER = (opt("--server", "https://maxey0-mcp.maxey0.workers.dev")).replace(/\/$/, "");
const VAULT = opt("--vault");
const DRY = flag("--dry-run");
const API = opt("--api", "https://api.anthropic.com");
if (!DRY && !VAULT) { console.error("Give --vault <vault id>, or --dry-run."); process.exit(2); }
if (!DRY && !process.env.ANTHROPIC_API_KEY) { console.error("Set ANTHROPIC_API_KEY in this terminal first (read -s ANTHROPIC_API_KEY && export ANTHROPIC_API_KEY)."); process.exit(2); }

const b64u = (b) => Buffer.from(b).toString("base64url");
const verifier = b64u(randomBytes(32));
const challenge = b64u(createHash("sha256").update(verifier).digest());
const state = b64u(randomBytes(16));
const resource = `${SERVER}/mcp`;

function openBrowser(url) {
  const [cmd, argv] = process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
    : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try { spawn(cmd, argv, { stdio: "ignore", detached: true }).unref(); } catch { /* the URL is printed anyway */ }
}

const codeP = new Promise((resolve, reject) => {
  const srv = createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname !== "/callback") { res.writeHead(404).end(); return; }
    const done = (status, text) => { res.writeHead(status, { "content-type": "text/plain; charset=utf-8" }).end(text); srv.close(); };
    if (u.searchParams.get("state") !== state) { done(400, "State didn't match. Nothing was stored."); reject(new Error("state mismatch")); return; }
    if (u.searchParams.get("error")) { done(400, `Sign-in ended: ${u.searchParams.get("error")}. Nothing was stored.`); reject(new Error(u.searchParams.get("error"))); return; }
    if (u.searchParams.get("iss") && u.searchParams.get("iss") !== SERVER) { done(400, "Issuer didn't match. Nothing was stored."); reject(new Error("issuer mismatch")); return; }
    done(200, "Signed in. You can close this tab and go back to the terminal.");
    resolve(u.searchParams.get("code"));
  });
  srv.listen(0, "127.0.0.1", () => srv.emit("ready", srv.address().port));
  srv.on("ready", async (port) => {
    try {
      const redirectUri = `http://127.0.0.1:${port}/callback`;
      const reg = await fetch(`${SERVER}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude0 vault", redirect_uris: [redirectUri], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }) });
      const client = await reg.json();
      if (!reg.ok || !client.client_id) throw new Error(`registration failed: ${reg.status} ${JSON.stringify(client)}`);
      codeP.client = client; codeP.redirectUri = redirectUri;
      const q = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: "S256", state, scope: "maxey0 offline_access", resource });
      const url = `${SERVER}/authorize?${q}`;
      console.log(`Open this page, type your workspace key, and press Allow:\n${url}\n`);
      if (!flag("--no-open")) openBrowser(url);
    } catch (e) { srv.close(); reject(e); }
  });
});

try {
  const code = await codeP;
  const { client, redirectUri } = codeP;
  const tr = await fetch(`${SERVER}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: client.client_id, code_verifier: verifier, resource }) });
  const tok = await tr.json();
  if (!tr.ok || !tok.access_token || !tok.refresh_token) throw new Error(`token exchange failed: ${tr.status} ${tok.error ?? ""}`);
  const credential = {
    display_name: "maxey0-mcp (Maxey0 SCWs)",
    auth: {
      type: "mcp_oauth",
      mcp_server_url: resource,
      access_token: tok.access_token,
      expires_at: new Date(Date.now() + (tok.expires_in ?? 3600) * 1000).toISOString(),
      refresh: { token_endpoint: `${SERVER}/oauth/token`, client_id: client.client_id, scope: "maxey0 offline_access", refresh_token: tok.refresh_token, token_endpoint_auth: { type: "none" } },
    },
  };
  if (DRY) {
    const shown = JSON.parse(JSON.stringify(credential));
    shown.auth.access_token = "(hidden)"; shown.auth.refresh.refresh_token = "(hidden)";
    console.log(JSON.stringify(shown, null, 2));
    console.log("Dry run: nothing was stored.");
    process.exit(0);
  }
  const vr = await fetch(`${API}/v1/vaults/${encodeURIComponent(VAULT)}/credentials`, { method: "POST", headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2026-10-21", "anthropic-beta": "managed-agents-2026-04-01", "content-type": "application/json" }, body: JSON.stringify(credential) });
  const vb = await vr.json().catch(() => ({}));
  if (!vr.ok) throw new Error(`vault rejected the credential: ${vr.status} ${vb.error?.message ?? ""}`);
  console.log(`Stored in vault ${VAULT} as credential ${vb.id}.`);
} catch (e) {
  console.error(`Stopped: ${e.message}`);
  process.exit(1);
}
