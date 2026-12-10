#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function walkJsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
      walkJsFiles(full, out);
    } else if (entry.isFile() && /\.(mjs|js)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const files = [
  ...walkJsFiles(path.join(ROOT, "src")),
  ...walkJsFiles(path.join(ROOT, "scripts")),
  ...walkJsFiles(path.join(ROOT, "test")),
].sort();

if (files.length === 0) {
  console.error("No JS files found to lint.");
  process.exit(1);
}

for (const file of files) {
  const res = spawnSync(process.execPath, ["--check", file], { stdio: "inherit" });
  if (res.status !== 0) process.exit(res.status ?? 1);
}

const bashCheck = spawnSync("bash", ["-n", path.join(ROOT, "install.sh")], { stdio: "inherit" });
if (bashCheck.status !== 0) process.exit(bashCheck.status ?? 1);

const oxlintWhich = spawnSync("bash", ["-lc", "command -v oxlint"], { encoding: "utf8" });
if (oxlintWhich.status === 0 && oxlintWhich.stdout.trim()) {
  const ox = spawnSync("oxlint", files, { stdio: "inherit" });
  if (ox.status !== 0) process.exit(ox.status ?? 1);
} else {
  console.log("oxlint not found, skipping");
}

console.log(`lint passed (${files.length} JS files + install.sh)`);
