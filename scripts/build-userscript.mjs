#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

import {
  pathKey,
  realpathOrResolved,
  resolveExtraModuleDirs,
  resolveStateDir,
} from "../src/relay/core/config.mjs";

const ENTRY_PATH = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(ENTRY_PATH), "..");
const MODULES_DIR = path.join(ROOT, "src", "userscript", "modules");
const CORE_ENTRY = path.join(ROOT, "src", "userscript", "core", "index.mjs");
const DIST_FILE = path.join(ROOT, "dist", "gemini-watch.user.js");

function toImportSpec(absFile) {
  const realFile = realpathOrResolved(absFile);
  const rel = path.relative(ROOT, realFile).replace(/\\/g, "/");
  if (!path.isAbsolute(rel)) {
    return rel.startsWith(".") ? rel : `./${rel}`;
  }
  return realFile.replace(/\\/g, "/");
}

export function resolveUserscriptModuleDirs({
  env = process.env,
  stateDir = resolveStateDir(env),
  includeExternal = true,
} = {}) {
  const dirs = [MODULES_DIR];
  if (includeExternal && env?.GEMINI_WATCH_NO_EXTERNAL_MODULES !== "1") {
    const external = resolveExtraModuleDirs(
      env?.GEMINI_WATCH_EXTRA_USERSCRIPT_MODULES,
      path.join(stateDir, "modules", "userscript"),
    );
    for (const dir of external) {
      if (pathKey(dir) !== pathKey(MODULES_DIR)) {
        dirs.push(dir);
      }
    }
  }
  return dirs;
}

function readPackageVersion() {
  const pkgPath = path.join(ROOT, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  return pkg.version || "1.0.0";
}

export function discoverModules(moduleDirs = resolveUserscriptModuleDirs()) {
  const dirs = Array.isArray(moduleDirs) ? moduleDirs : [moduleDirs];
  const discovered = [];
  const seenNames = new Set();

  for (const dir of dirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const isExternal = pathKey(dir) !== pathKey(MODULES_DIR);
    const names = entries
      .filter(
        (entry) => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()),
      )
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));

    for (const name of names) {
      if (seenNames.has(name)) continue;
      const modDir = path.join(dir, name);
      const entryFile = path.join(modDir, "index.mjs");
      try {
        if (!fs.statSync(modDir).isDirectory()) continue;
        if (!fs.statSync(entryFile).isFile()) continue;
      } catch {
        continue;
      }
      seenNames.add(name);
      const source = fs.readFileSync(entryFile, "utf8");
      const fragMatch = /descriptionFragment\s*[:=]\s*["'`]([^"'`]+)["'`]/.exec(source);
      discovered.push({
        name,
        entryFile,
        external: isExternal,
        descriptionFragment: fragMatch ? fragMatch[1].trim() : "",
      });
    }
  }
  discovered.sort((a, b) => a.name.localeCompare(b.name));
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
  lines.push(`import { boot } from ${JSON.stringify(toImportSpec(CORE_ENTRY))};`);
  modules.forEach((mod, idx) => {
    lines.push(`import mod_${idx} from ${JSON.stringify(toImportSpec(mod.entryFile))};`);
  });
  const list = modules.map((_, idx) => `mod_${idx}`).join(", ");
  lines.push(`boot([${list}], { version: ${JSON.stringify(version)} });`);
  return lines.join("\n") + "\n";
}

export async function buildUserscript({
  outFile = DIST_FILE,
  moduleDirs = resolveUserscriptModuleDirs(),
} = {}) {
  const version = readPackageVersion();
  const modules = discoverModules(moduleDirs);
  const virtualCode = createVirtualEntryCode(version, modules);
  const banner = buildBanner(version, modules);

  fs.mkdirSync(path.dirname(outFile), { recursive: true });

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
    outfile: outFile,
    banner: { js: banner },
    plugins: [virtualEntryPlugin],
    logLevel: "warning",
  });

  const stat = fs.statSync(outFile);
  return { outFile, size: stat.size, modules };
}

async function main() {
  const res = await buildUserscript();
  console.log(
    `Built ${path.relative(ROOT, res.outFile)} (${res.size} bytes, ${res.modules.length} modules: ${res.modules.map((m) => m.name).join(", ")})`,
  );
}

const isMainModule =
  Boolean(process.argv[1]) &&
  pathKey(realpathOrResolved(process.argv[1])) === pathKey(realpathOrResolved(ENTRY_PATH));

if (isMainModule) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
