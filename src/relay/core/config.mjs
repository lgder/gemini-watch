import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CORE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(CORE_DIR, "..", "..", "..");
export const DEFAULT_MODULES_DIR = path.resolve(CORE_DIR, "..", "modules");
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 8710;
export const MAX_ID_BYTES = 512;
export const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;
export const DEFAULT_DIAG_MAX_DETAIL_CHARS = 2000;
export const PACK_DEFAULT_SCAN_ROOTS = ["~/repo", "~/kworkspace/src/wps.cn/drive"];

export function stripMatchingQuotes(value) {
  const str = String(value ?? "");
  if (str.length >= 2) {
    const first = str[0];
    const last = str[str.length - 1];
    if ((first === '"' || first === "'") && first === last) {
      return str.slice(1, -1);
    }
  }
  return str;
}

export function expandHomePath(rawPath, baseDir = os.homedir()) {
  const unquoted = stripMatchingQuotes(String(rawPath ?? "").trim());
  if (!unquoted || unquoted === "~") return os.homedir();
  if (unquoted.startsWith("~/")) return path.resolve(os.homedir(), unquoted.slice(2));
  return path.isAbsolute(unquoted) ? path.resolve(unquoted) : path.resolve(baseDir, unquoted);
}

export function realpathOrResolved(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

export function parseAllowedRoots(rawEnv, defaultRoot) {
  const parsedEntries =
    typeof rawEnv === "string" && rawEnv.trim()
      ? rawEnv
          .split(/[:,]/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
  const entries = parsedEntries.length > 0 ? parsedEntries : [defaultRoot];
  const seen = new Set();
  const roots = [];
  for (const entry of entries) {
    const resolved = realpathOrResolved(expandHomePath(entry, defaultRoot));
    if (!seen.has(resolved)) {
      seen.add(resolved);
      roots.push(resolved);
    }
  }
  return roots;
}

export function isInsideRoot(targetReal, rootReal) {
  const rel = path.relative(rootReal, targetReal);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function clampInt(value, min, max, fallback) {
  if (value === null || value === undefined || String(value).trim() === "") return fallback;
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function shortenHomePath(absPath) {
  const home = os.homedir();
  const resolved = path.resolve(absPath);
  if (resolved === home) return "~";
  if (resolved.startsWith(`${home}${path.sep}`)) {
    return `~/${resolved.slice(home.length + 1).replace(/\\/g, "/")}`;
  }
  return resolved;
}

export function utf8Bytes(value) {
  return Buffer.byteLength(String(value), "utf8");
}

/** 标识符规则：非空、≤512 字节、无控制字符。 */
export function isValidIdentifier(value) {
  if (typeof value !== "string" || value.trim() === "") return false;
  if (utf8Bytes(value) > MAX_ID_BYTES) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

export function errorCode(err) {
  if (!err) return "unknown";
  return String(err.code || err.message || err).slice(0, 120);
}

export function resolveDirInsideRoots(rawCwd, { defaultCwd, allowedRoots }) {
  let candidate;
  if (typeof rawCwd === "string" && rawCwd.trim() !== "") {
    const unquoted = stripMatchingQuotes(rawCwd.trim());
    if (!unquoted.trim()) {
      return { ok: false, status: 400, error: "bad_cwd", cwd: rawCwd };
    }
    candidate = expandHomePath(unquoted, defaultCwd);
  } else {
    candidate = path.resolve(defaultCwd);
  }

  let realCwd;
  try {
    if (!fs.statSync(candidate).isDirectory()) {
      return { ok: false, status: 400, error: "bad_cwd", cwd: candidate };
    }
    realCwd = fs.realpathSync(candidate);
  } catch {
    return { ok: false, status: 400, error: "bad_cwd", cwd: candidate };
  }

  const realRoots = allowedRoots.map((root) => realpathOrResolved(root));
  if (!realRoots.some((rootReal) => isInsideRoot(realCwd, rootReal))) {
    return {
      ok: false,
      status: 403,
      error: "cwd_not_allowed",
      cwd: realCwd,
      allowed_roots: realRoots,
    };
  }
  return { ok: true, cwd: realCwd };
}

export function resolveStateDir(env = process.env, explicitDir = null) {
  if (typeof explicitDir === "string" && explicitDir.trim()) {
    return expandHomePath(explicitDir.trim());
  }
  if (typeof env?.GEMINI_WATCH_STATE_DIR === "string" && env.GEMINI_WATCH_STATE_DIR.trim()) {
    return expandHomePath(env.GEMINI_WATCH_STATE_DIR.trim());
  }
  if (typeof env?.XDG_STATE_HOME === "string" && env.XDG_STATE_HOME.trim()) {
    return path.join(expandHomePath(env.XDG_STATE_HOME.trim()), "gemini-watch");
  }
  return path.join(os.homedir(), ".local", "state", "gemini-watch");
}

export function parsePathListEnv(rawEnv, fallbackList) {
  if (typeof rawEnv === "string" && rawEnv.trim()) {
    return rawEnv
      .split(/[:,]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [...fallbackList];
}

export function loadConfig(options = {}) {
  const env = options.env ?? process.env;
  const host = options.host ?? DEFAULT_HOST;
  const port =
    options.port !== undefined && options.port !== null
      ? Number(options.port)
      : Number(env.PORT ?? DEFAULT_PORT);
  const stateDir = resolveStateDir(env, options.stateDir ?? null);
  const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : REPO_ROOT;
  const modulesDir = options.modulesDir ? path.resolve(options.modulesDir) : DEFAULT_MODULES_DIR;
  const userscriptPath =
    typeof options.userscriptPath === "string" && options.userscriptPath.trim()
      ? expandHomePath(options.userscriptPath.trim())
      : typeof env.GEMINI_USERSCRIPT_PATH === "string" && env.GEMINI_USERSCRIPT_PATH.trim()
        ? expandHomePath(env.GEMINI_USERSCRIPT_PATH.trim())
        : path.join(repoRoot, "dist", "gemini-watch.user.js");

  const defaultCwd = expandHomePath(
    (typeof options.execCwd === "string" ? options.execCwd : env.EXEC_CWD)?.trim() || os.homedir(),
    os.homedir(),
  );
  const packAllowedRoots = parseAllowedRoots(
    options.packAllowedRoots ?? env.PACK_ALLOWED_ROOTS ?? env.EXEC_ALLOWED_ROOTS,
    defaultCwd,
  );
  const packScanRoots = parsePathListEnv(
    options.packScanRoots ?? env.PACK_SCAN_ROOTS,
    PACK_DEFAULT_SCAN_ROOTS,
  );

  return {
    env,
    host,
    port,
    repoRoot,
    modulesDir,
    stateDir,
    userscriptPath,
    defaultCwd,
    packAllowedRoots,
    packScanRoots,
    tokenPath: path.join(stateDir, "token"),
    repliesJsonlPath: path.join(stateDir, "replies.jsonl"),
    diagJsonlPath: path.join(stateDir, "diag.jsonl"),
    execJsonlPath: path.join(stateDir, "exec.jsonl"),
    repoPacksConfigPath: path.join(stateDir, "repo-packs.json"),
    patchAppliedJsonlPath: path.join(stateDir, "patch-applied.jsonl"),
    maxBodyBytes: options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
    diagMaxDetailChars: options.diagMaxDetailChars ?? DEFAULT_DIAG_MAX_DETAIL_CHARS,
  };
}
