// Bundles the command-line runner (scripts/inventory-sync.mjs and the engine it imports) with the repo's own
// esbuild, so it runs on plain Node 20 on EAST, the same way ops/host-lifecycle is built:
//   npm run inventory:build
//   node --env-file=.env ops/inventory/dist/run.mjs --mode=incremental
import { build } from "esbuild";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
mkdirSync(join(here, "dist"), { recursive: true });
await build({
  entryPoints: [join(here, "../../scripts/inventory-sync.mjs")],
  outfile: join(here, "dist/run.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  sourcemap: false,
  logLevel: "warning",
  external: ["@supabase/supabase-js"],
});
console.log("built ops/inventory/dist/run.mjs");
