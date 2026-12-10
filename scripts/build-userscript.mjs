#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MODULES_DIR = path.join(ROOT, "src", "userscript", "modules");
const CORE_ENTRY = path.join(ROOT, "src", "userscript", "core", "index.mjs");
const DIST_FILE = path.join(ROOT, "dist", "gemini-watch.user.js");

function toPosixRelativeImport(absFile) {
  const rel = path.relative(ROOT, absFile).replace(/\\/g, "/");
  return rel.startsWith(".") ? rel : `./${rel}`;
}

function readPackageVersion() {
  const pkgPath = path.join(ROOT, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  return pkg.version || "1.0.0";
}

function discoverModules() {
  if (!fs.existsSync(MODULES_DIR)) return [];
  const entries = fs.readdirSync(MODULES_DIR, { withFileTypes: true });
  const names = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const discovered = [];
  for (const name of names) {
    const entryFile = path.join(MODULES_DIR, name, "index.mjs");
    if (!fs.existsSync(entryFile)) continue;
    const source = fs.readFileSync(entryFile, "utf8");
    const fragMatch = /descriptionFragment\s*[:=]\s*["'`]([^"'`]+)["'`]/.exec(source);
    discovered.push({
      name,
      entryFile,
      descriptionFragment: fragMatch ? fragMatch[1].trim() : "",
    });
  }
  return discovered;
}

function buildBanner(version, modules) {
  const fragments = modules.map((m) => m.descriptionFragment).filter(Boolean);
  const description =
    fragments.length > 0
      ? `Gemini 网页增强与本机 Relay 联动：回复归档，支持 ${fragments.join("、")}`
      : "Gemini 网页增强与本机 Relay 联动：模块化回复归档与本机工具集成";

  return [
    "// ==UserScript==",
    "// @name         Gemini Watch",
    "// @namespace    local.gemini-watch",
    `// @version      ${version}`,
    `// @description  ${description}`,
    "// @match        https://gemini.google.com/*",
    "// @grant        GM_xmlhttpRequest",
    "// @grant        GM_addStyle",
    "// @grant        unsafeWindow",
    "// @connect      127.0.0.1",
    "// @updateURL    http://127.0.0.1:8710/gemini-watch.user.js",
    "// @downloadURL  http://127.0.0.1:8710/gemini-watch.user.js",
    "// @run-at       document-idle",
    "// @noframes",
    "// ==/UserScript==",
  ].join("\n");
}

function createVirtualEntryCode(version, modules) {
  const lines = [];
  lines.push(`import { boot } from ${JSON.stringify(toPosixRelativeImport(CORE_ENTRY))};`);
  modules.forEach((mod, idx) => {
    lines.push(`import mod_${idx} from ${JSON.stringify(toPosixRelativeImport(mod.entryFile))};`);
  });
  const list = modules.map((_, idx) => `mod_${idx}`).join(", ");
  lines.push(`boot([${list}], { version: ${JSON.stringify(version)} });`);
  return lines.join("\n") + "\n";
}

async function main() {
  const version = readPackageVersion();
  const modules = discoverModules();
  const virtualCode = createVirtualEntryCode(version, modules);
  const banner = buildBanner(version, modules);

  fs.mkdirSync(path.dirname(DIST_FILE), { recursive: true });

  const virtualEntryPlugin = {
    name: "gemini-watch-virtual-entry",
    setup(build) {
      build.onResolve({ filter: /^virtual:userscript-entry$/ }, () => ({
        path: "virtual:userscript-entry",
        namespace: "gemini-watch-virtual",
      }));
      build.onLoad({ filter: /.*/, namespace: "gemini-watch-virtual" }, () => ({
        contents: virtualCode,
        resolveDir: ROOT,
        loader: "js",
      }));
    },
  };

  await esbuild.build({
    entryPoints: ["virtual:userscript-entry"],
    bundle: true,
    format: "iife",
    platform: "browser",
    target: ["es2022"],
    charset: "utf8",
    outfile: DIST_FILE,
    banner: { js: banner },
    plugins: [virtualEntryPlugin],
    logLevel: "warning",
  });

  const stat = fs.statSync(DIST_FILE);
  console.log(
    `Built ${path.relative(ROOT, DIST_FILE)} (${stat.size} bytes, ${modules.length} modules: ${modules.map((m) => m.name).join(", ")})`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
