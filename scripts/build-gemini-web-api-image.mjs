#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);

function arg(name, fallback) {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
}

const context = path.resolve(root, arg("--context", "vendor/gemini-web-to-api"));
const tag = arg(
  "--tag",
  `ultrarouter/gemini-web-to-api:local-${new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 12)}`
);

if (!fs.existsSync(path.join(context, "Dockerfile"))) {
  console.error(`No Dockerfile at ${context}. Vendor the source first.`);
  process.exit(1);
}

console.log(`[build] context=${context}`);
console.log(`[build] tag=${tag}`);

const child = spawn("docker", ["build", "-t", tag, context], {
  stdio: "inherit",
  windowsHide: true,
});

child.on("error", (error) => {
  console.error(`[build] failed to start docker: ${error.message}`);
  process.exit(1);
});
child.on("exit", (code) => {
  if (code === 0) console.log(`\n[build] done: ${tag}`);
  process.exit(code ?? 1);
});
