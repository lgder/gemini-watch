#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findExecutableInPath } from "../src/relay/core/config.mjs";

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

let checkedInstallSh = false;
if (process.platform !== "win32") {
  const bashBin = findExecutableInPath("bash");
  if (bashBin) {
    const bashCheck = spawnSync(bashBin, ["-n", path.join(ROOT, "install.sh")], {
      stdio: "inherit",
    });
    if (bashCheck.status !== 0) process.exit(bashCheck.status ?? 1);
    checkedInstallSh = true;
  } else {
    console.log("bash not found, skipping install.sh syntax check");
  }
} else {
  console.log("win32 detected, skipping install.sh bash -n check");
}

const oxlintBin = findExecutableInPath("oxlint");
if (oxlintBin) {
  let ox;
  if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(oxlintBin)) {
    const cmdLine = `""${oxlintBin}" ${files.map((f) => `"${f}"`).join(" ")}"`;
    ox = spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", cmdLine], {
      stdio: "inherit",
      windowsVerbatimArguments: true,
    });
  } else {
    ox = spawnSync(oxlintBin, files, { stdio: "inherit" });
  }
  if (ox.status !== 0) process.exit(ox.status ?? 1);
} else {
  console.log("oxlint not found, skipping");
}

console.log(
  `lint passed (${files.length} JS files${checkedInstallSh ? " + install.sh" : ""})`,
);
