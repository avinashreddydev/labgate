// Bundle the CLI into one dependency-free file and stage the release assets.
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, readFileSync, writeFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
await build({
  entryPoints: ["src/cli.ts"],
  outfile: "dist/labgate.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  banner: { js: "#!/usr/bin/env node" },
  define: { LABGATE_VERSION: JSON.stringify(version) },
});
chmodSync("dist/labgate.mjs", 0o755);
const digest = createHash("sha256").update(readFileSync("dist/labgate.mjs")).digest("hex");
writeFileSync("dist/labgate.mjs.sha256", `${digest}  labgate.mjs\n`);
copyFileSync("install.sh", "dist/install.sh");
console.log(`dist/labgate.mjs ${version} sha256:${digest.slice(0, 12)}`);
