#!/usr/bin/env node
/**
 * gemini-watch relay
 *
 * 模块化本地伴生服务，仅监听 127.0.0.1：
 *   - Core 基座：配置加载、JSONL/原子 JSON 存储、Token 鉴权、HTTP 路由、
 *     回复归档（POST /api/replies + 同步隔离 onReplySaved 钩子）、仓库注册表、服务与健康聚合。
 *   - 自动发现模块：扫描 src/relay/modules/<name>/index.mjs 并按 order / 目录名确定性注册。
 */

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { errorCode, loadConfig, pathKey, realpathOrResolved } from "./core/config.mjs";
import {
  createRouter,
  isValidLoopbackHost,
  readBody,
  readJsonBody,
  sendJSON,
} from "./core/http.mjs";
import { createRepliesCore } from "./core/replies.mjs";
import { createRepoRegistry } from "./core/repo-registry.mjs";
import {
  appendJsonl,
  loadToken,
  readTailMatchingJsonl,
  tokenMatches,
  writeJsonAtomic,
} from "./core/storage.mjs";

const ENTRY_PATH = fileURLToPath(import.meta.url);

function defaultLog(msg, fields = {}) {
  const line = JSON.stringify({ time: new Date().toISOString(), msg, ...fields });
  process.stdout.write(`${line}\n`);
}

function writePidFileSafe(pidPath, payload, log) {
  if (!pidPath) return;
  try {
    writeJsonAtomic(pidPath, payload);
  } catch (err) {
    log("pid_file_write_failed", { path: pidPath, error: errorCode(err) });
  }
}

function removePidFileIfOwned(pidPath) {
  if (!pidPath) return;
  try {
    const raw = fs.readFileSync(pidPath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed?.pid === process.pid) {
      fs.rmSync(pidPath, { force: true });
    }
  } catch {
    /* ignore */
  }
}

async function discoverModules(modulesDirs, log) {
  const dirs = Array.isArray(modulesDirs) ? modulesDirs : [modulesDirs];
  const discovered = [];
  const seenDirNames = new Set();
  const seenModuleNames = new Set();

  for (const modulesDir of dirs) {
    if (!modulesDir || !fs.existsSync(modulesDir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(modulesDir, { withFileTypes: true });
    } catch (err) {
      log("modules_scan_failed", { dir: modulesDir, error: errorCode(err) });
      continue;
    }

    const dirNames = entries
      .filter((ent) => !ent.name.startsWith(".") && (ent.isDirectory() || ent.isSymbolicLink()))
      .map((ent) => ent.name)
      .sort();

    for (const dirName of dirNames) {
      const modDirPath = path.join(modulesDir, dirName);
      const entryPath = path.join(modDirPath, "index.mjs");
      try {
        if (!fs.statSync(modDirPath).isDirectory()) continue;
        if (!fs.statSync(entryPath).isFile()) continue;
      } catch {
        continue;
      }
      if (seenDirNames.has(dirName)) {
        log("module_duplicate_skipped", { dirName, path: entryPath });
        continue;
      }
      const resolvedEntry = realpathOrResolved(entryPath);
      const modNs = await import(pathToFileURL(resolvedEntry).href);
      const mod = modNs?.default;
      if (!mod || typeof mod.register !== "function") {
        throw new Error(
          `Invalid relay module at ${entryPath}: default export must provide register(ctx)`,
        );
      }
      const name = typeof mod.name === "string" && mod.name.trim() ? mod.name.trim() : dirName;
      if (seenModuleNames.has(name)) {
        log("module_duplicate_skipped", { name, dirName, path: entryPath });
        continue;
      }
      seenDirNames.add(dirName);
      seenModuleNames.add(name);
      const order = Number.isFinite(mod.order) ? mod.order : 100;
      discovered.push({ name, order, dirName, entryPath, register: mod.register });
    }
  }

  discovered.sort((a, b) =>
    a.order !== b.order ? a.order - b.order : a.dirName.localeCompare(b.dirName),
  );
  return discovered;
}

export async function createRelayServer(options = {}) {
  const config = loadConfig(options);
  const log = typeof options.logger === "function" ? options.logger : defaultLog;

  fs.mkdirSync(config.stateDir, { recursive: true });
  const token = loadToken(config.tokenPath);

  const services = new Map();
  const healthProviders = new Map();
  const loadedModules = [];

  const repos = createRepoRegistry({
    configPath: config.repoPacksConfigPath,
    defaultCwd: config.defaultCwd,
    allowedRoots: config.packAllowedRoots,
    allowNonSystemDrives: config.packAllowNonSystemDrives,
    platform: config.platform,
    env: config.env,
    scanRoots: config.packScanRoots,
    log,
  });

  let repliesCore = null;

  const router = createRouter({
    config,
    getToken: () => token,
    log,
    getCoreReplyStats: () =>
      repliesCore ? repliesCore.getStats() : { received: 0, lastReply: null },
    getLoadedModules: () => [...loadedModules],
    getHealthExtras: () => {
      const out = {};
      for (const [namespace, fn] of healthProviders.entries()) {
        try {
          out[namespace] = fn();
        } catch (err) {
          out[namespace] = { ok: false, error: errorCode(err) };
        }
      }
      return out;
    },
  });

  repliesCore = createRepliesCore({
    config,
    addRoute: router.addRoute,
    log,
  });

  function registerService(name, api) {
    if (typeof name !== "string" || !name.trim()) {
      throw new TypeError("registerService requires a non-empty name");
    }
    services.set(name.trim(), api);
  }

  function getService(name) {
    return services.get(name) ?? null;
  }

  function registerHealth(namespace, fn) {
    if (typeof namespace !== "string" || !namespace.trim() || typeof fn !== "function") {
      throw new TypeError("registerHealth requires (namespace, fn)");
    }
    healthProviders.set(namespace.trim(), fn);
  }

  const baseCtx = {
    config,
    repos,
    storage: {
      appendJsonl,
      writeJsonAtomic,
      readTailMatchingJsonl,
      loadToken,
      tokenMatches,
    },
    http: {
      sendJSON,
      readBody,
      readJsonBody,
      isValidLoopbackHost,
    },
    addRoute: router.addRoute,
    registerHealth,
    registerService,
    getService,
    onReplySaved: repliesCore.onReplySaved,
    log,
  };

  const modules = await discoverModules(
    [config.modulesDir, ...(config.extraModulesDirs ?? [])],
    log,
  );
  for (const mod of modules) {
    const moduleCtx = {
      ...baseCtx,
      onReplySaved: (nameOrFn, maybeFn) => {
        if (typeof nameOrFn === "function") {
          return repliesCore.onReplySaved(mod.name, nameOrFn);
        }
        return repliesCore.onReplySaved(nameOrFn, maybeFn);
      },
    };
    await mod.register(moduleCtx);
    loadedModules.push(mod.name);
  }

  const server = http.createServer((req, res) => {
    router.handleRequest(req, res);
  });

  async function start() {
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(config.port, config.host);
    });
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : config.port;
    config.port = actualPort;
    writePidFileSafe(
      config.pidPath,
      {
        pid: process.pid,
        port: actualPort,
        started_at: new Date().toISOString(),
        entry: ENTRY_PATH,
      },
      log,
    );
    return {
      host: config.host,
      port: actualPort,
      baseUrl: `http://${config.host}:${actualPort}`,
    };
  }

  async function close({ drainTimeoutMs = 3000 } = {}) {
    await router.waitForIdle(drainTimeoutMs);
    removePidFileIfOwned(config.pidPath);
    if (!server.listening) return;
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections?.();
    });
  }

  return {
    server,
    ctx: baseCtx,
    config,
    token,
    modules: loadedModules,
    start,
    close,
  };
}

export async function startRelayServer(options = {}) {
  const instance = await createRelayServer(options);
  const { server, config, ctx, modules } = instance;

  server.on("error", (err) => {
    ctx.log("server_error", { error: errorCode(err) });
    process.exitCode = 1;
  });

  const info = await instance.start();
  ctx.log("relay_started", {
    host: info.host,
    port: info.port,
    pid: process.pid,
    state_dir: config.stateDir,
    userscript: config.userscriptPath,
    replies_jsonl: config.repliesJsonlPath,
    modules,
  });

  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      ctx.log("relay_stopping", { signal });
      const forceTimer = setTimeout(() => process.exit(0), 5000);
      forceTimer.unref?.();
      instance
        .close({ drainTimeoutMs: 3000 })
        .catch(() => {})
        .finally(() => {
          clearTimeout(forceTimer);
          process.exit(0);
        });
    });
  }

  return { ...instance, ...info };
}

const isMainModule =
  Boolean(process.argv[1]) &&
  pathKey(realpathOrResolved(process.argv[1])) === pathKey(realpathOrResolved(ENTRY_PATH));

if (isMainModule) {
  startRelayServer().catch((err) => {
    defaultLog("relay_boot_failed", { error: errorCode(err) });
    process.exit(1);
  });
}
