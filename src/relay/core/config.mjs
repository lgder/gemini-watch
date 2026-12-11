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
export const PACK_DEFAULT_SCAN_ROOTS = [
  "~/repo",
  "~/repos",
  "~/projects",
  "~/code",
  "~/kworkspace/src/wps.cn/drive",
];

function pathModFor(platform = process.platform) {
  return platform === "win32" ? path.win32 : path.posix;
}

export function stripWindowsExtendedPrefix(targetPath) {
  const str = String(targetPath ?? "");
  if (str.startsWith("\\\\?\\UNC\\") || str.startsWith("\\\\?\\unc\\")) {
    return `\\\\${str.slice(8)}`;
  }
  if (str.startsWith("\\\\?\\")) {
    return str.slice(4);
  }
  return str;
}

export function isDriveRelativeWindowsPath(targetPath) {
  return /^[a-zA-Z]:(?![\\/])/.test(String(targetPath ?? ""));
}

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

export function expandHomePath(
  rawPath,
  baseDir = os.homedir(),
  { platform = process.platform, homeDir = os.homedir() } = {},
) {
  const p = pathModFor(platform);
  const unquoted = stripMatchingQuotes(String(rawPath ?? "").trim());
  if (!unquoted || unquoted === "~") return p.resolve(homeDir);
  if (unquoted.startsWith("~/") || unquoted.startsWith("~\\")) {
    return p.resolve(homeDir, unquoted.slice(2));
  }
  const normalized = platform === "win32" ? stripWindowsExtendedPrefix(unquoted) : unquoted;
  return p.isAbsolute(normalized) ? p.resolve(normalized) : p.resolve(baseDir, normalized);
}

export function realpathOrResolved(targetPath, { platform = process.platform } = {}) {
  const p = pathModFor(platform);
  const cleaned =
    platform === "win32" ? stripWindowsExtendedPrefix(targetPath) : String(targetPath ?? "");
  if (platform === process.platform) {
    try {
      const real = fs.realpathSync(cleaned);
      return platform === "win32" ? stripWindowsExtendedPrefix(real) : real;
    } catch {
      return p.resolve(cleaned);
    }
  }
  return p.resolve(cleaned);
}

export function pathKey(targetPath, platform = process.platform) {
  const p = pathModFor(platform);
  const cleaned =
    platform === "win32"
      ? stripWindowsExtendedPrefix(String(targetPath ?? ""))
      : String(targetPath ?? "");
  const resolved = p.resolve(cleaned);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function parsePathListEnv(rawEnv, fallbackList = [], { platform = process.platform } = {}) {
  if (typeof rawEnv === "string" && rawEnv.trim()) {
    const sepRe = platform === "win32" ? /[;,]/ : /[:,]/;
    return rawEnv
      .split(sepRe)
      .map((s) => stripMatchingQuotes(s.trim()))
      .filter(Boolean);
  }
  return [...fallbackList];
}

export function parseAllowedRoots(
  rawEnv,
  defaultRoot,
  { platform = process.platform, homeDir = os.homedir() } = {},
) {
  const parsedEntries = parsePathListEnv(rawEnv, [], { platform });
  const entries = parsedEntries.length > 0 ? parsedEntries : [defaultRoot];
  const seen = new Set();
  const roots = [];
  for (const entry of entries) {
    const resolved = realpathOrResolved(expandHomePath(entry, defaultRoot, { platform, homeDir }), {
      platform,
    });
    const key = pathKey(resolved, platform);
    if (!seen.has(key)) {
      seen.add(key);
      roots.push(resolved);
    }
  }
  return roots;
}

export function isInsideRoot(targetReal, rootReal, { platform = process.platform } = {}) {
  const p = pathModFor(platform);
  const normTarget = pathKey(targetReal, platform);
  const normRoot = pathKey(rootReal, platform);
  const rel = p.relative(normRoot, normTarget);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel));
}

export function clampInt(value, min, max, fallback) {
  if (value === null || value === undefined || String(value).trim() === "") return fallback;
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function shortenHomePath(
  absPath,
  { homeDir = os.homedir(), platform = process.platform } = {},
) {
  const p = pathModFor(platform);
  const cleanHome = p.resolve(platform === "win32" ? stripWindowsExtendedPrefix(homeDir) : homeDir);
  const resolved = p.resolve(platform === "win32" ? stripWindowsExtendedPrefix(absPath) : absPath);
  const homeCompare = platform === "win32" ? cleanHome.toLowerCase() : cleanHome;
  const resolvedCompare = platform === "win32" ? resolved.toLowerCase() : resolved;

  if (resolvedCompare === homeCompare) return "~";
  const prefix = homeCompare.endsWith(p.sep) ? homeCompare : `${homeCompare}${p.sep}`;
  if (resolvedCompare.startsWith(prefix)) {
    const tail = resolved.slice(prefix.length).replace(/\\/g, "/");
    return tail ? `~/${tail}` : "~";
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

export function getWindowsSystemDrive(env = process.env, fallbackPath = "") {
  const raw =
    getEnvValueCaseInsensitive(env, "SystemDrive", "win32") ||
    getEnvValueCaseInsensitive(env, "SystemRoot", "win32") ||
    fallbackPath ||
    "C:";
  const match = String(raw).trim().match(/^([a-zA-Z]):/);
  return match ? `${match[1].toUpperCase()}:` : "C:";
}

export function isWindowsNonSystemDrivePath(
  targetPath,
  { env = process.env, platform = process.platform, fallbackPath = "" } = {},
) {
  if (platform !== "win32") return false;
  const cleaned = stripWindowsExtendedPrefix(String(targetPath ?? "").trim());
  const match = cleaned.match(/^([a-zA-Z]):[\\/]/);
  if (!match) return false;
  const drive = `${match[1].toUpperCase()}:`;
  return drive !== getWindowsSystemDrive(env, fallbackPath);
}

export function resolveDirInsideRoots(
  rawCwd,
  {
    defaultCwd,
    allowedRoots,
    platform = process.platform,
    allowNonSystemDrives = false,
    env = process.env,
    homeDir = os.homedir(),
    statSync = fs.statSync,
    resolveRealpath = null,
  },
) {
  let candidate;
  if (typeof rawCwd === "string" && rawCwd.trim() !== "") {
    const unquoted = stripMatchingQuotes(rawCwd.trim());
    if (!unquoted.trim()) {
      return { ok: false, status: 400, error: "bad_cwd", cwd: rawCwd };
    }
    if (platform === "win32" && isDriveRelativeWindowsPath(unquoted)) {
      return { ok: false, status: 400, error: "bad_cwd", cwd: rawCwd };
    }
    candidate = expandHomePath(unquoted, defaultCwd, { platform, homeDir });
  } else {
    candidate = pathModFor(platform).resolve(defaultCwd);
  }

  let realCwd;
  try {
    if (!statSync(candidate).isDirectory()) {
      return { ok: false, status: 400, error: "bad_cwd", cwd: candidate };
    }
    realCwd = resolveRealpath
      ? resolveRealpath(candidate)
      : realpathOrResolved(candidate, { platform });
  } catch {
    return { ok: false, status: 400, error: "bad_cwd", cwd: candidate };
  }

  const realRoots = allowedRoots.map((root) => realpathOrResolved(root, { platform }));
  const insideAllowedRoot = realRoots.some((rootReal) =>
    isInsideRoot(realCwd, rootReal, { platform }),
  );
  const allowedByDrive =
    allowNonSystemDrives &&
    isWindowsNonSystemDrivePath(realCwd, { env, platform, fallbackPath: defaultCwd });
  if (!insideAllowedRoot && !allowedByDrive) {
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

export function resolveStateDir(
  env = process.env,
  explicitDir = null,
  { platform = process.platform, homeDir = os.homedir(), existsSync = fs.existsSync } = {},
) {
  const p = pathModFor(platform);
  if (typeof explicitDir === "string" && explicitDir.trim()) {
    return expandHomePath(explicitDir.trim(), homeDir, { platform, homeDir });
  }
  if (typeof env?.GEMINI_WATCH_STATE_DIR === "string" && env.GEMINI_WATCH_STATE_DIR.trim()) {
    return expandHomePath(env.GEMINI_WATCH_STATE_DIR.trim(), homeDir, { platform, homeDir });
  }
  if (typeof env?.XDG_STATE_HOME === "string" && env.XDG_STATE_HOME.trim()) {
    const xdgRaw = env.XDG_STATE_HOME.trim();
    // Ignore MSYS/Git Bash POSIX-style XDG_STATE_HOME (e.g. /c/Users/...) on Windows
    const isMsysPosixPath =
      platform === "win32" && xdgRaw.startsWith("/") && !xdgRaw.startsWith("//");
    if (!isMsysPosixPath) {
      return p.join(expandHomePath(xdgRaw, homeDir, { platform, homeDir }), "gemini-watch");
    }
  }
  if (platform === "win32") {
    const localAppData =
      (typeof env?.LOCALAPPDATA === "string" && env.LOCALAPPDATA.trim()) ||
      p.join(homeDir, "AppData", "Local");
    return p.join(expandHomePath(localAppData, homeDir, { platform, homeDir }), "gemini-watch");
  }
  if (platform === "darwin") {
    const nativeDir = p.join(homeDir, "Library", "Application Support", "gemini-watch");
    const legacyDir = p.join(homeDir, ".local", "state", "gemini-watch");
    if (!existsSync(nativeDir) && existsSync(legacyDir)) {
      return legacyDir;
    }
    return nativeDir;
  }
  return p.join(homeDir, ".local", "state", "gemini-watch");
}

export function getEnvValueCaseInsensitive(env, key, platform = process.platform) {
  if (!env || typeof env !== "object") return undefined;
  if (Object.prototype.hasOwnProperty.call(env, key) && env[key] !== undefined) {
    return env[key];
  }
  if (platform !== "win32") return undefined;
  const target = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target && v !== undefined) return v;
  }
  return undefined;
}

export function findExecutableInPath(
  cmd,
  {
    env = process.env,
    platform = process.platform,
    statSync = fs.statSync,
    lstatSync = fs.lstatSync,
    accessSync = fs.accessSync,
  } = {},
) {
  if (!cmd || typeof cmd !== "string") return null;
  const trimmed = stripMatchingQuotes(cmd.trim());
  if (!trimmed) return null;

  const p = pathModFor(platform);
  const isWin = platform === "win32";
  const pathDelimiter = isWin ? ";" : ":";
  const pathextRaw = isWin
    ? String(getEnvValueCaseInsensitive(env, "PATHEXT", platform) || ".COM;.EXE;.BAT;.CMD")
    : "";
  const pathextList = isWin
    ? pathextRaw
        .split(";")
        .map((ext) => ext.trim().toLowerCase())
        .filter((ext) => ext.startsWith("."))
    : [];

  const canExecuteFile = (candidate) => {
    try {
      const st = statSync(candidate);
      if (st.isFile()) {
        if (!isWin) accessSync(candidate, fs.constants.X_OK);
        return true;
      }
      return false;
    } catch (err) {
      // Windows MSIX App Execution Alias (e.g. wt.exe in WindowsApps) may throw EINVAL/EACCES on statSync
      if (isWin && (err?.code === "EINVAL" || err?.code === "EACCES")) {
        try {
          const lst = lstatSync(candidate);
          return !lst.isDirectory();
        } catch {
          return false;
        }
      }
      return false;
    }
  };

  const tryWithExtensions = (basePath) => {
    if (!isWin) return canExecuteFile(basePath) ? basePath : null;
    const lower = basePath.toLowerCase();
    const hasKnownExt = pathextList.some((ext) => lower.endsWith(ext));
    if (hasKnownExt) return canExecuteFile(basePath) ? basePath : null;
    for (const ext of pathextList) {
      const withExt = `${basePath}${ext}`;
      if (canExecuteFile(withExt)) return withExt;
    }
    return null;
  };

  const isPathLike = trimmed.includes("/") || trimmed.includes("\\");
  if (isPathLike) {
    return tryWithExtensions(trimmed);
  }

  const envPath = String(getEnvValueCaseInsensitive(env, "PATH", platform) || "");
  for (const rawDir of envPath.split(pathDelimiter)) {
    const dir = stripMatchingQuotes(rawDir.trim());
    if (!dir) continue;
    const candidate = p.join(dir, trimmed);
    const matched = tryWithExtensions(candidate);
    if (matched) return matched;
  }
  return null;
}

export function resolveExtraModuleDirs(
  rawEnv,
  defaultDir = null,
  { platform = process.platform, homeDir = os.homedir() } = {},
) {
  const entries = parsePathListEnv(rawEnv, [], { platform });
  const candidates = [];
  if (typeof defaultDir === "string" && defaultDir.trim()) {
    candidates.push(defaultDir.trim());
  }
  candidates.push(...entries);
  const seen = new Set();
  const dirs = [];
  for (const entry of candidates) {
    const resolved = realpathOrResolved(expandHomePath(entry, homeDir, { platform, homeDir }), {
      platform,
    });
    const key = pathKey(resolved, platform);
    if (!seen.has(key)) {
      seen.add(key);
      dirs.push(resolved);
    }
  }
  return dirs;
}

export function loadConfig(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const host = options.host ?? DEFAULT_HOST;
  const port =
    options.port !== undefined && options.port !== null
      ? Number(options.port)
      : Number(env.PORT ?? DEFAULT_PORT);
  const rawLabel =
    options.label !== undefined && options.label !== null
      ? String(options.label)
      : typeof env.GEMINI_WATCH_LABEL === "string"
        ? env.GEMINI_WATCH_LABEL
        : "";
  const label = rawLabel.replace(/[\r\n]+/g, " ").trim().slice(0, 64) || null;
  const stateDir = resolveStateDir(env, options.stateDir ?? null, { platform });
  const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : REPO_ROOT;
  const modulesDir = options.modulesDir ? path.resolve(options.modulesDir) : DEFAULT_MODULES_DIR;
  const disableExternal =
    options.extraModulesDirs === null ||
    env.GEMINI_WATCH_NO_EXTERNAL_MODULES === "1" ||
    (Boolean(options.modulesDir) && !Array.isArray(options.extraModulesDirs));
  const extraModulesDirs = disableExternal
    ? []
    : Array.isArray(options.extraModulesDirs)
      ? options.extraModulesDirs.map((dir) =>
          realpathOrResolved(expandHomePath(dir, os.homedir(), { platform }), { platform }),
        )
      : resolveExtraModuleDirs(
          env.GEMINI_WATCH_EXTRA_RELAY_MODULES,
          pathModFor(platform).join(stateDir, "modules", "relay"),
          { platform },
        );
  const userscriptPath =
    typeof options.userscriptPath === "string" && options.userscriptPath.trim()
      ? expandHomePath(options.userscriptPath.trim(), os.homedir(), { platform })
      : typeof env.GEMINI_USERSCRIPT_PATH === "string" && env.GEMINI_USERSCRIPT_PATH.trim()
        ? expandHomePath(env.GEMINI_USERSCRIPT_PATH.trim(), os.homedir(), { platform })
        : path.join(repoRoot, "dist", "gemini-watch.user.js");

  const defaultCwd = expandHomePath(
    (typeof options.execCwd === "string" ? options.execCwd : env.EXEC_CWD)?.trim() || os.homedir(),
    os.homedir(),
    { platform },
  );
  const rawPackAllowedRoots =
    options.packAllowedRoots ?? env.PACK_ALLOWED_ROOTS ?? env.EXEC_ALLOWED_ROOTS;
  const hasExplicitPackAllowedRoots =
    typeof rawPackAllowedRoots === "string" && rawPackAllowedRoots.trim().length > 0;
  const packAllowNonSystemDrives = platform === "win32" && !hasExplicitPackAllowedRoots;
  const packAllowedRoots = parseAllowedRoots(rawPackAllowedRoots, defaultCwd, { platform });
  if (packAllowNonSystemDrives && repoRoot) {
    const resolvedRepoRoot = realpathOrResolved(repoRoot, { platform });
    const repoKey = pathKey(resolvedRepoRoot, platform);
    if (!packAllowedRoots.some((root) => pathKey(root, platform) === repoKey)) {
      packAllowedRoots.push(resolvedRepoRoot);
    }
  }
  const packScanRoots = parsePathListEnv(
    options.packScanRoots ?? env.PACK_SCAN_ROOTS,
    PACK_DEFAULT_SCAN_ROOTS,
    { platform },
  );

  return {
    env,
    platform,
    host,
    port,
    label,
    repoRoot,
    modulesDir,
    extraModulesDirs,
    stateDir,
    userscriptPath,
    defaultCwd,
    packAllowedRoots,
    packAllowNonSystemDrives,
    packScanRoots,
    tokenPath: path.join(stateDir, "token"),
    pidPath: path.join(stateDir, "relay.pid"),
    supervisorPidPath: path.join(stateDir, "supervisor.pid"),
    logPath: path.join(stateDir, "relay.log"),
    repliesJsonlPath: path.join(stateDir, "replies.jsonl"),
    diagJsonlPath: path.join(stateDir, "diag.jsonl"),
    execJsonlPath: path.join(stateDir, "exec.jsonl"),
    repoPacksConfigPath: path.join(stateDir, "repo-packs.json"),
    patchAppliedJsonlPath: path.join(stateDir, "patch-applied.jsonl"),
    maxBodyBytes: options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
    diagMaxDetailChars: options.diagMaxDetailChars ?? DEFAULT_DIAG_MAX_DETAIL_CHARS,
  };
}
