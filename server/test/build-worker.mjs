// Bundles src/worker.ts into build/worker.mjs for test/worker.test.mjs, with @cloudflare/workers-oauth-provider
// replaced by test/stub-oauth-provider.ts. Runs under node (esbuild) or bun (Bun.build).
import { fileURLToPath } from "node:url";
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const plugin = { name: "stub-oauth", setup(b) { b.onResolve({ filter: /^@cloudflare\/workers-oauth-provider$/ }, () => ({ path: here("./stub-oauth-provider.ts") })); } };
if (typeof Bun !== "undefined") {
  const r = await Bun.build({ entrypoints: [here("./worker-entry.ts")], target: "node", format: "esm", plugins: [plugin] });
  if (!r.success) { console.error(r.logs); process.exit(1); }
  await Bun.write(here("../build/worker.mjs"), r.outputs[0]);
} else {
  const { build } = await import("esbuild");
  await build({ entryPoints: [here("./worker-entry.ts")], bundle: true, format: "esm", platform: "node", outfile: here("../build/worker.mjs"), plugins: [plugin], logLevel: "warning" });
}
