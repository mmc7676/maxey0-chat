// Drives scripts/vault-credential.mjs --dry-run against a local worker: plays the browser part.
import { spawn } from "node:child_process";
const BASE = process.argv[2] || "http://localhost:8787";
const KEY = process.env.WORKSPACE_KEY || "test-key-0123456789abcdef";
const child = spawn(process.execPath, [new URL("../scripts/vault-credential.mjs", import.meta.url).pathname, "--dry-run", "--no-open", "--server", BASE], { stdio: ["ignore", "pipe", "pipe"] });
let out = "", err = "";
child.stderr.on("data", (d) => (err += d));
child.stdout.on("data", async (d) => {
  const before = out; out += d;
  const m = out.match(/(http:\/\/localhost:\d+\/authorize\?\S+)/);
  if (!m || before.includes("/authorize?")) return;
  const page = await fetch(m[1]);
  const html = await page.text();
  const handle = html.match(/name="handle" value="([^"]+)"/)[1];
  const cookie = (page.headers.getSetCookie() || []).map((c) => c.split(";")[0]).join("; ");
  const post = await fetch(`${BASE}/authorize`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: new URLSearchParams({ handle, decision: "approve", key: KEY }) });
  await fetch(post.headers.get("location")); // the browser landing on the script's loopback callback
});
child.on("exit", (code) => {
  const shown = out.slice(out.indexOf("{"));
  let cred = null; try { cred = JSON.parse(shown.slice(0, shown.lastIndexOf("}") + 1)); } catch {}
  const checks = [
    [code === 0, "script exits 0"],
    [cred?.auth?.type === "mcp_oauth" && cred.auth.mcp_server_url === `${BASE}/mcp`, "credential is mcp_oauth for <server>/mcp"],
    [cred?.auth?.refresh?.token_endpoint === `${BASE}/oauth/token` && cred.auth.refresh.token_endpoint_auth.type === "none", "refresh block points at the token endpoint as a public client"],
    [!out.includes("owner:") && out.includes("(hidden)"), "no token printed (tokens start with owner:)"],
  ];
  for (const [c, n] of checks) console.log(`${c ? "ok  " : "FAIL"} ${n}`);
  if (err) console.log("stderr:", err);
  process.exit(checks.every(([c]) => c) ? 0 : 1);
});
