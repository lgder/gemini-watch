import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
  clampInt,
  errorCode,
  expandHomePath,
  findExecutableInPath,
  getEnvValueCaseInsensitive,
  isInsideRoot,
  isWindowsNonSystemDrivePath,
  parsePathListEnv,
  pathKey,
  realpathOrResolved,
  shortenHomePath,
  stripMatchingQuotes,
  stripWindowsExtendedPrefix,
} from "../../core/config.mjs";
import { resolveExecShell, runGitBuffer, runShellCommand } from "../../core/process.mjs";
import { deriveArchiveStem, resolveGitRepoContext } from "../../core/repo-registry.mjs";
import { appendJsonl, parseJSON, unlinkWithRetrySync } from "../../core/storage.mjs";

export const PATCH_DEFAULT_SCAN_DIRS = ["~/Downloads"];
export const PATCH_DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
export const PATCH_SCAN_MAX_FILES = 30;
const MAKE_DEFAULT_TIMEOUT_MS = 90000;
const MAKE_MAX_TIMEOUT_MS = 120000;
const WINDOWS_SCAN_DIRS_CACHE_TTL_MS = 5000;

export function expandWindowsEnvVars(rawValue, env = process.env, homeDir = os.homedir()) {
  return String(rawValue ?? "").replace(/%([^%]+)%/g, (full, name) => {
    const val = getEnvValueCaseInsensitive(env, name, "win32");
    if (typeof val === "string" && val.length > 0) return val;
    if (name.toLowerCase() === "userprofile" && homeDir) return homeDir;
    return full;
  });
}

export function parseWindowsRegQueryValue(stdout) {
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const match = line.match(/^\s*\S+\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/i);
    if (match && match[1]) {
      return match[1].trim();
    }
  }
  return null;
}

function defaultQueryWindowsDownloadsDir({ env = process.env, homeDir = os.homedir() } = {}) {
  const keyPath = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders";
  const valueNames = [
    "{374DE290-123F-4565-9164-39C4925E467B}",
    "{7D83EE9B-2244-4E70-B1F5-5393042AF1E4}",
  ];
  for (const valueName of valueNames) {
    try {
      const res = spawnSync("reg.exe", ["query", keyPath, "/v", valueName], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 2000,
      });
      if (res.status !== 0 || !res.stdout) continue;
      const raw = parseWindowsRegQueryValue(res.stdout);
      if (raw) {
        const expanded = expandWindowsEnvVars(raw, env, homeDir).trim();
        if (expanded) return expanded;
      }
    } catch {
      /* ignore */
    }
  }
  return null;
}

function readJsonQuiet(filePath, readFileSync) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function collectChromiumDownloadDirs(userDataDir, { readFileSync }) {
  const out = [];
  const profileNames = [];
  const addProfile = (name) => {
    if (typeof name === "string" && name.trim() && !profileNames.includes(name.trim())) {
      profileNames.push(name.trim());
    }
  };
  const localState = readJsonQuiet(path.win32.join(userDataDir, "Local State"), readFileSync);
  if (Array.isArray(localState?.profile?.last_active_profiles)) {
    for (const prof of localState.profile.last_active_profiles) addProfile(prof);
  }
  addProfile(localState?.profile?.last_used);
  addProfile("Default");

  for (const prof of profileNames) {
    const prefs = readJsonQuiet(path.win32.join(userDataDir, prof, "Preferences"), readFileSync);
    const dir = prefs?.download?.default_directory;
    if (typeof dir === "string" && dir.trim()) {
      out.push(dir.trim());
    }
  }
  return out;
}

function collectFirefoxDownloadDirs(firefoxRoot, { readFileSync }) {
  let iniText;
  try {
    iniText = readFileSync(path.win32.join(firefoxRoot, "profiles.ini"), "utf8");
  } catch {
    return [];
  }
  const profileDirs = [];
  let section = "";
  let currentPath = "";
  let currentRelative = true;
  let currentDefault = false;

  const commitProfile = () => {
    if (section.toLowerCase().startsWith("profile") && currentDefault && currentPath) {
      const full = currentRelative ? path.win32.join(firefoxRoot, currentPath) : currentPath;
      if (!profileDirs.includes(full)) profileDirs.push(full);
    }
    currentPath = "";
    currentRelative = true;
    currentDefault = false;
  };

  for (const rawLine of String(iniText).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      commitProfile();
      section = line.slice(1, -1).trim();
      continue;
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx < 0) continue;
    const key = line.slice(0, eqIdx).trim().toLowerCase();
    const val = line.slice(eqIdx + 1).trim();
    if (section.toLowerCase().startsWith("install") && key === "default" && val) {
      const full = path.win32.isAbsolute(val) ? val : path.win32.join(firefoxRoot, val);
      if (!profileDirs.includes(full)) profileDirs.unshift(full);
    } else if (section.toLowerCase().startsWith("profile")) {
      if (key === "path") currentPath = val;
      else if (key === "isrelative") currentRelative = val !== "0";
      else if (key === "default") currentDefault = val === "1";
    }
  }
  commitProfile();

  const out = [];
  for (const profDir of profileDirs) {
    let prefsJs;
    try {
      prefsJs = readFileSync(path.win32.join(profDir, "prefs.js"), "utf8");
    } catch {
      continue;
    }
    const folderListMatch = prefsJs.match(
      /user_pref\(\s*["']browser\.download\.folderList["']\s*,\s*(\d+)\s*\)/,
    );
    if (!folderListMatch || Number(folderListMatch[1]) !== 2) continue;
    const dirMatch = prefsJs.match(
      /user_pref\(\s*["']browser\.download\.dir["']\s*,\s*"((?:\\.|[^"\\])*)"\s*\)/,
    );
    if (dirMatch && dirMatch[1]) {
      const unescaped = dirMatch[1].replace(/\\(["\\])/g, "$1").trim();
      if (unescaped) out.push(unescaped);
    }
  }
  return out;
}

export function resolveDefaultPatchScanDirs({
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
  readFileSync = fs.readFileSync,
  statSync = fs.statSync,
  queryWindowsDownloadsDir = defaultQueryWindowsDownloadsDir,
} = {}) {
  if (platform !== "win32") {
    return [...PATCH_DEFAULT_SCAN_DIRS];
  }

  const localAppData =
    getEnvValueCaseInsensitive(env, "LOCALAPPDATA", "win32") ||
    path.win32.join(homeDir, "AppData", "Local");
  const appData =
    getEnvValueCaseInsensitive(env, "APPDATA", "win32") ||
    path.win32.join(homeDir, "AppData", "Roaming");

  const candidates = [];

  // 1. 浏览器默认下载目录（Chrome / Edge / Brave / Chromium / Vivaldi / Firefox）
  const chromiumUserDataDirs = [
    path.win32.join(localAppData, "Google", "Chrome", "User Data"),
    path.win32.join(localAppData, "Microsoft", "Edge", "User Data"),
    path.win32.join(localAppData, "BraveSoftware", "Brave-Browser", "User Data"),
    path.win32.join(localAppData, "Chromium", "User Data"),
    path.win32.join(localAppData, "Vivaldi", "User Data"),
  ];
  for (const userDataDir of chromiumUserDataDirs) {
    candidates.push(...collectChromiumDownloadDirs(userDataDir, { readFileSync }));
  }
  candidates.push(
    ...collectFirefoxDownloadDirs(path.win32.join(appData, "Mozilla", "Firefox"), { readFileSync }),
  );

  // 2. Windows 已知文件夹 Downloads（注册表 User Shell Folders，适配移动过下载目录的情况）
  try {
    const winDownloads = queryWindowsDownloadsDir({ env, homeDir });
    if (typeof winDownloads === "string" && winDownloads.trim()) {
      candidates.push(winDownloads.trim());
    }
  } catch {
    /* ignore */
  }

  // 3. 标准回退目录 ~/Downloads
  candidates.push(path.win32.join(homeDir, "Downloads"));

  const seen = new Set();
  const existing = [];
  for (const rawDir of candidates) {
    const withEnv = expandWindowsEnvVars(rawDir, env, homeDir).trim();
    if (!withEnv) continue;
    const expanded = expandHomePath(withEnv, homeDir, { platform: "win32", homeDir });
    const key = pathKey(expanded, "win32");
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      if (statSync(expanded).isDirectory()) {
        existing.push(expanded);
      }
    } catch {
      /* skip non-existent candidate */
    }
  }

  return existing.length > 0 ? existing : [...PATCH_DEFAULT_SCAN_DIRS];
}

function unquoteGitPath(raw) {
  const trimmed = String(raw ?? "").trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return trimmed;
}

function normalizeDiffPath(rawPath, prefixChar) {
  let p = unquoteGitPath(rawPath);
  if (!p || p === "/dev/null") return null;
  const tabIdx = p.indexOf("\t");
  if (tabIdx >= 0) p = p.slice(0, tabIdx).trim();
  if (!p || p === "/dev/null") return null;
  if (prefixChar && p.startsWith(`${prefixChar}/`)) {
    p = p.slice(2);
  }
  return p.replace(/\\/g, "/");
}

export function isUnsafePatchPath(relPath) {
  if (!relPath || typeof relPath !== "string") return true;
  if (relPath.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(relPath)) return true;
  const parts = relPath.split("/");
  if (parts.some((seg) => seg === ".." || seg === ".git")) return true;
  return false;
}

function parseDiffGitHeader(line) {
  const rest = line.slice("diff --git ".length).trim();
  if (!rest) return null;
  const tokens = [];
  let i = 0;
  while (i < rest.length && tokens.length < 2) {
    while (i < rest.length && rest[i] === " ") i += 1;
    if (i >= rest.length) break;
    if (rest[i] === '"') {
      let end = i + 1;
      while (end < rest.length) {
        if (rest[end] === "\\" && end + 1 < rest.length) {
          end += 2;
          continue;
        }
        if (rest[end] === '"') {
          end += 1;
          break;
        }
        end += 1;
      }
      tokens.push(rest.slice(i, end));
      i = end;
    } else {
      let end = i;
      while (end < rest.length && rest[end] !== " ") end += 1;
      tokens.push(rest.slice(i, end));
      i = end;
    }
  }
  if (tokens.length < 2) return null;
  return {
    oldPath: normalizeDiffPath(tokens[0], "a"),
    newPath: normalizeDiffPath(tokens[1], "b"),
  };
}

export function parsePatchMetadata(content, filename = "", maxBytes = PATCH_DEFAULT_MAX_BYTES) {
  if (typeof content !== "string" || !content.trim()) {
    return {
      valid: false,
      error: "empty_patch",
      headerRepo: null,
      files: [],
      existingFiles: [],
      addedFiles: [],
      unsafePaths: [],
      hunks: 0,
      additions: 0,
      deletions: 0,
    };
  }
  if (Buffer.byteLength(content, "utf8") > maxBytes) {
    return {
      valid: false,
      error: "patch_too_large",
      headerRepo: null,
      files: [],
      existingFiles: [],
      addedFiles: [],
      unsafePaths: [],
      hunks: 0,
      additions: 0,
      deletions: 0,
    };
  }

  const lines = content.split(/\r?\n/);
  let headerRepo = null;
  let sawDiffStart = false;
  const fileEntries = [];
  let current = null;
  let hunks = 0;
  let additions = 0;
  let deletions = 0;
  let inHunk = false;

  const commitCurrent = () => {
    if (!current) return;
    if (current.oldPath || current.newPath) {
      let status = "modified";
      if (!current.oldPath && current.newPath) status = "added";
      else if (current.oldPath && !current.newPath) status = "deleted";
      else if (current.oldPath && current.newPath && current.oldPath !== current.newPath) {
        status = "renamed";
      }
      fileEntries.push({
        oldPath: current.oldPath,
        newPath: current.newPath,
        path: current.newPath || current.oldPath,
        status,
      });
    }
    current = null;
  };

  for (const line of lines) {
    if (!sawDiffStart) {
      const headerMatch = line.match(
        /^(?:#\s*(?:repo|target-repo|repository)\s*[:=]\s*|X-Repo\s*:\s*)(.+)$/i,
      );
      if (headerMatch && !headerRepo) {
        const candidate = headerMatch[1].trim().replace(/^["'`]|["'`]$/g, "");
        if (candidate) headerRepo = candidate;
      }
    }

    if (line.startsWith("diff --git ")) {
      sawDiffStart = true;
      inHunk = false;
      commitCurrent();
      const parsed = parseDiffGitHeader(line);
      current = {
        oldPath: parsed?.oldPath ?? null,
        newPath: parsed?.newPath ?? null,
      };
      continue;
    }

    if (line.startsWith("--- ")) {
      sawDiffStart = true;
      inHunk = false;
      const oldP = normalizeDiffPath(line.slice(4), "a");
      if (!current) current = { oldPath: oldP, newPath: null };
      else current.oldPath = oldP;
      continue;
    }

    if (line.startsWith("+++ ")) {
      sawDiffStart = true;
      inHunk = false;
      const newP = normalizeDiffPath(line.slice(4), "b");
      if (!current) current = { oldPath: null, newPath: newP };
      else current.newPath = newP;
      continue;
    }

    if (line.startsWith("@@ ")) {
      sawDiffStart = true;
      inHunk = true;
      hunks += 1;
      continue;
    }

    if (inHunk) {
      if (line.startsWith("+") && !line.startsWith("+++ ")) additions += 1;
      else if (line.startsWith("-") && !line.startsWith("--- ")) deletions += 1;
    }
  }
  commitCurrent();

  const unsafePaths = [];
  const existingFiles = [];
  const addedFiles = [];
  for (const entry of fileEntries) {
    for (const p of [entry.oldPath, entry.newPath]) {
      if (p && isUnsafePatchPath(p) && !unsafePaths.includes(p)) {
        unsafePaths.push(p);
      }
    }
    if (entry.status === "added") {
      if (entry.newPath) addedFiles.push(entry.newPath);
    } else if (entry.oldPath) {
      existingFiles.push(entry.oldPath);
    }
  }

  return {
    valid: sawDiffStart && fileEntries.length > 0,
    error: sawDiffStart && fileEntries.length > 0 ? null : "invalid_patch",
    filename: path.basename(String(filename || "")),
    headerRepo,
    files: fileEntries,
    existingFiles,
    addedFiles,
    unsafePaths,
    hunks,
    additions,
    deletions,
  };
}

function cleanPatchFilenameBase(filename) {
  let base = path.basename(String(filename ?? "")).trim();
  base = base.replace(/\.(?:patch|diff)$/i, "");
  base = base.replace(/\s*\(\d+\)\s*$/, "").trim();
  return base;
}

function resolveRepoGitTarget(repoDir, { platform = process.platform } = {}) {
  const gitCtx = resolveGitRepoContext(repoDir, { platform });
  if (gitCtx.isDetachedWorktree && gitCtx.gitDir && gitCtx.workTree) {
    return {
      gitCtx,
      gitArgsPrefix: ["--git-dir", gitCtx.gitDir, "--work-tree", gitCtx.workTree],
      workTree: gitCtx.workTree,
      isDetachedWorktree: true,
    };
  }
  return {
    gitCtx,
    gitArgsPrefix: ["-C", repoDir],
    workTree: repoDir,
    isDetachedWorktree: false,
  };
}

function probeCandidateOverlap(candidate, meta) {
  const stem = candidate.stem;
  const baseDir = candidate.work_tree_resolved || resolveRepoGitTarget(candidate.resolved).workTree;
  const allPaths = meta.files.map((f) => f.path).filter(Boolean);
  const allPrefixedWithStem =
    allPaths.length > 0 &&
    allPaths.every((p) => p.toLowerCase().startsWith(`${stem.toLowerCase()}/`));

  const countHits = (stripPrefix) => {
    let existingHits = 0;
    let parentHits = 0;
    for (const rel of meta.existingFiles) {
      const targetRel = stripPrefix ? rel.slice(stem.length + 1) : rel;
      if (!targetRel) continue;
      if (fs.existsSync(path.join(baseDir, targetRel))) {
        existingHits += 1;
      }
    }
    for (const rel of meta.addedFiles) {
      const targetRel = stripPrefix ? rel.slice(stem.length + 1) : rel;
      const parentDir = path.posix.dirname(targetRel);
      if (parentDir === "." || fs.existsSync(path.join(baseDir, parentDir))) {
        parentHits += 1;
      }
    }
    return { existingHits, parentHits };
  };

  const p1 = countHits(false);
  if (!allPrefixedWithStem) {
    return {
      stripLevel: 1,
      existingHits: p1.existingHits,
      existingTotal: meta.existingFiles.length,
      parentHits: p1.parentHits,
    };
  }
  const p2 = countHits(true);
  if (
    p2.existingHits > p1.existingHits ||
    (p1.existingHits === 0 && p2.parentHits > p1.parentHits)
  ) {
    return {
      stripLevel: 2,
      existingHits: p2.existingHits,
      existingTotal: meta.existingFiles.length,
      parentHits: p2.parentHits,
    };
  }
  return {
    stripLevel: 1,
    existingHits: p1.existingHits,
    existingTotal: meta.existingFiles.length,
    parentHits: p1.parentHits,
  };
}

// ---------------------------------------------------------------------------
// Makefile `all` 目标解析
// ---------------------------------------------------------------------------

const MAKEFILE_CANDIDATES = ["GNUmakefile", "makefile", "Makefile"];
const MAKE_ALL_TARGET_RE = /^ *(?:[^:#=\s]+\s+)*all(?:\s+[^:#=\s]+)*\s*:(?!=)/;
const MAKE_INCLUDE_RE = /^ *[-s]?include\s+(.+)$/;
const MAKE_VAR_ASSIGN_RE =
  /^ *(?:export\s+|override\s+)*([A-Za-z0-9_.-]+)\s*(::=|:=|\+=|\?=|=)\s*(.*)$/;
const MAKE_MAX_INCLUDE_DEPTH = 8;

function findRepoMakefile(repoDir) {
  if (!repoDir || typeof repoDir !== "string") return null;
  for (const name of MAKEFILE_CANDIDATES) {
    const full = path.join(repoDir, name);
    try {
      if (fs.statSync(full).isFile()) return full;
    } catch {
      /* ignore */
    }
  }
  return null;
}

function stripMakeComments(rawLine) {
  return rawLine.replace(/(^|[^\\])#.*/, "$1");
}

function expandMakeVars(text, vars, extraVars = {}, { unwrapWildcard = false } = {}) {
  let out = String(text ?? "");
  const makefileDir = extraVars.MAKEFILE_DIR ?? "";
  out = out.replace(
    /\$\(dir\s+\$\(abspath\s+\$\(lastword\s+\$\(MAKEFILE_LIST\)\)\)\)|\$\(dir\s+\$\(lastword\s+\$\(MAKEFILE_LIST\)\)\)/g,
    makefileDir,
  );
  for (let pass = 0; pass < 4 && /\$[({]/.test(out); pass += 1) {
    const next = out.replace(/\$\(([A-Za-z0-9_.-]+)\)|\$\{([A-Za-z0-9_.-]+)\}/g, (full, a, b) => {
      const name = a ?? b;
      if (Object.prototype.hasOwnProperty.call(extraVars, name)) return extraVars[name];
      if (vars.has(name)) return vars.get(name);
      return full;
    });
    if (next === out) break;
    out = next;
  }
  if (unwrapWildcard) {
    out = out.replace(
      /\$\(wildcard\s+([^()]+)\)|\$\{wildcard\s+([^{}]+)\}/g,
      (_, a, b) => a ?? b ?? "",
    );
  }
  return out;
}

function fallbackGlobSync(relPattern, cwd) {
  const normalized = relPattern.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return [];

  const matches = [];
  const segToRegex = (seg) => {
    const escaped = seg
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, "[^/]*")
      .replace(/\?/g, "[^/]");
    return new RegExp(`^${escaped}$`);
  };

  const walk = (dir, idx, relAcc) => {
    if (idx >= segments.length) {
      if (relAcc) matches.push(relAcc);
      return;
    }
    const seg = segments[idx];
    if (!/[*?[\]]/.test(seg)) {
      const nextFull = path.join(dir, seg);
      if (fs.existsSync(nextFull)) {
        walk(nextFull, idx + 1, relAcc ? `${relAcc}/${seg}` : seg);
      }
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return;
    }
    const re = segToRegex(seg);
    for (const name of entries.sort()) {
      if (!re.test(name)) continue;
      walk(path.join(dir, name), idx + 1, relAcc ? `${relAcc}/${name}` : name);
    }
  };

  walk(cwd, 0, "");
  return matches.sort();
}

function resolveMakeIncludePaths(rawArgs, repoRootReal, vars, extraVars) {
  const expanded = expandMakeVars(rawArgs, vars, extraVars, { unwrapWildcard: true });
  const resolved = [];
  for (const rawToken of expanded.trim().split(/\s+/)) {
    const token = stripMatchingQuotes(rawToken);
    if (!token || token.includes("$")) continue;
    if (/[*?[\]]/.test(token)) {
      let relPattern = token;
      if (path.isAbsolute(token)) {
        const prefix = token.split(/[*?[\]]/)[0];
        if (!isInsideRoot(path.resolve(prefix || "/"), repoRootReal)) continue;
        relPattern = path.relative(repoRootReal, token);
      }
      if (!relPattern || relPattern.startsWith("..") || path.isAbsolute(relPattern)) continue;
      try {
        const matches =
          typeof fs.globSync === "function"
            ? fs.globSync(relPattern, { cwd: repoRootReal }).sort()
            : fallbackGlobSync(relPattern, repoRootReal);
        for (const match of matches) {
          const full = path.resolve(repoRootReal, match);
          if (isInsideRoot(realpathOrResolved(full), repoRootReal)) {
            resolved.push(full);
          }
        }
      } catch {
        /* ignore invalid glob */
      }
      continue;
    }
    const resolvedInc = path.resolve(repoRootReal, token);
    if (isInsideRoot(realpathOrResolved(resolvedInc), repoRootReal)) {
      resolved.push(resolvedInc);
    }
  }
  return resolved;
}

function makefileContentHasAllTarget(
  filePath,
  repoRootReal,
  visited = new Set(),
  depth = 0,
  vars = new Map(),
) {
  if (depth > MAKE_MAX_INCLUDE_DEPTH) return false;
  let real;
  try {
    real = fs.realpathSync(filePath);
  } catch {
    return false;
  }
  if (visited.has(real)) return false;
  visited.add(real);

  let content;
  try {
    const st = fs.statSync(real);
    if (!st.isFile() || st.size > 1024 * 1024) return false;
    content = fs.readFileSync(real, "utf8").replace(/^\uFEFF/, "");
  } catch {
    return false;
  }

  const makefileDir = `${path.dirname(real)}${path.sep}`;
  const extraVars = {
    CURDIR: repoRootReal,
    PWD: repoRootReal,
    MAKEFILE_DIR: makefileDir,
  };
  let recipePrefix = "\t";
  const unfolded = content.replace(/\\\r?\n/g, " ");
  for (const rawLine of unfolded.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(recipePrefix)) continue;
    const trimmed = rawLine.trimStart();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const codeOnly = stripMakeComments(rawLine);

    const varMatch = codeOnly.match(MAKE_VAR_ASSIGN_RE);
    if (varMatch) {
      const [, name, op, rawVal] = varMatch;
      const val = rawVal.trim();
      if (name === ".RECIPEPREFIX") {
        recipePrefix = val ? val[0] : "\t";
        continue;
      }
      const nextVal = expandMakeVars(val, vars, extraVars);
      if (op === "?=") {
        if (!vars.has(name)) vars.set(name, nextVal);
      } else if (op === "+=") {
        const prev = vars.get(name);
        vars.set(name, prev ? `${prev} ${nextVal}` : nextVal);
      } else {
        vars.set(name, nextVal);
      }
      continue;
    }

    if (MAKE_ALL_TARGET_RE.test(codeOnly)) return true;
    if (codeOnly.includes("$")) {
      const expandedLine = expandMakeVars(codeOnly, vars, extraVars);
      if (MAKE_ALL_TARGET_RE.test(expandedLine)) return true;
    }

    const incMatch = codeOnly.match(MAKE_INCLUDE_RE);
    if (incMatch) {
      const incPaths = resolveMakeIncludePaths(incMatch[1], repoRootReal, vars, extraVars);
      for (const incPath of incPaths) {
        if (makefileContentHasAllTarget(incPath, repoRootReal, visited, depth + 1, vars)) {
          return true;
        }
      }
    }
  }
  return false;
}

export function hasMakeAllTarget(repoDir) {
  const makefilePath = findRepoMakefile(repoDir);
  if (!makefilePath) return false;
  return makefileContentHasAllTarget(makefilePath, realpathOrResolved(repoDir));
}

function formatRepoSummary(repo) {
  if (!repo) return null;
  const target = repo.work_tree_resolved
    ? { workTree: repo.work_tree_resolved, isDetachedWorktree: true }
    : resolveRepoGitTarget(repo.resolved);
  const isDetachedWorktree = Boolean(repo.is_detached_worktree || target.isDetachedWorktree);
  const workTreeResolved = target.workTree || repo.resolved;
  return {
    name: repo.name,
    stem: repo.stem ?? deriveArchiveStem(repo.resolved),
    path: repo.path,
    resolved: repo.resolved,
    ...(isDetachedWorktree
      ? {
          is_detached_worktree: true,
          work_tree: repo.work_tree ?? shortenHomePath(workTreeResolved),
          work_tree_resolved: workTreeResolved,
        }
      : {}),
    has_make_all:
      typeof repo.has_make_all === "boolean"
        ? repo.has_make_all
        : hasMakeAllTarget(workTreeResolved),
  };
}

export function identifyPatchTarget({
  filename = "",
  content = "",
  candidates = [],
  recentPacks = [],
  defaultCwd = os.homedir(),
  maxBytes = PATCH_DEFAULT_MAX_BYTES,
}) {
  const meta = parsePatchMetadata(content, filename, maxBytes);
  if (!meta.valid) {
    return {
      status: "invalid_patch",
      error: meta.error || "invalid_patch",
      match_reason: null,
      confidence: "none",
      repo: null,
      strip_level: 1,
      candidates: [],
      meta,
    };
  }
  if (meta.unsafePaths.length > 0) {
    return {
      status: "unsafe_patch",
      error: "unsafe_patch_path",
      unsafe_paths: meta.unsafePaths,
      match_reason: null,
      confidence: "none",
      repo: null,
      strip_level: 1,
      candidates: [],
      meta,
    };
  }

  const recentSet = new Set(recentPacks.map((r) => pathKey(r.resolved)));
  const gitRepos = candidates
    .filter((c) => c && c.exists && c.is_git && !c.is_bare_git)
    .map((c) => ({
      ...c,
      stem: deriveArchiveStem(c.resolved),
      isRecent: recentSet.has(pathKey(c.resolved)),
    }));

  const disambiguate = (matches, reason, confidence) => {
    if (matches.length === 0) return null;
    const scored = matches.map((repo) => ({
      repo,
      overlap: probeCandidateOverlap(repo, meta),
    }));
    if (scored.length === 1) {
      return {
        status: "matched",
        error: null,
        match_reason: reason,
        confidence,
        repo: formatRepoSummary(scored[0].repo),
        strip_level: scored[0].overlap.stripLevel,
        candidates: scored.map((s) => formatRepoSummary(s.repo)),
        meta,
      };
    }
    scored.sort((a, b) => {
      if (b.overlap.existingHits !== a.overlap.existingHits) {
        return b.overlap.existingHits - a.overlap.existingHits;
      }
      if (Number(b.repo.isRecent) !== Number(a.repo.isRecent)) {
        return Number(b.repo.isRecent) - Number(a.repo.isRecent);
      }
      return 0;
    });
    const top = scored[0];
    const second = scored[1];
    if (
      top.overlap.existingHits > second.overlap.existingHits ||
      (top.overlap.existingHits === second.overlap.existingHits &&
        top.repo.isRecent &&
        !second.repo.isRecent)
    ) {
      return {
        status: "matched",
        error: null,
        match_reason: reason,
        confidence,
        repo: formatRepoSummary(top.repo),
        strip_level: top.overlap.stripLevel,
        candidates: scored.map((s) => formatRepoSummary(s.repo)),
        meta,
      };
    }
    return {
      status: "ambiguous",
      error: "ambiguous_repo",
      match_reason: reason,
      confidence: "low",
      repo: null,
      strip_level: 1,
      candidates: scored.map((s) => formatRepoSummary(s.repo)),
      meta,
    };
  };

  // 1. 补丁头部显式注释 (# repo: <stem> 或 # target-repo: <path>)
  if (meta.headerRepo) {
    const hint = meta.headerRepo.trim();
    const hintLower = hint.toLowerCase();
    const hintExpanded =
      hint.includes("/") || hint.includes("\\") || hint.startsWith("~")
        ? pathKey(realpathOrResolved(expandHomePath(hint, defaultCwd)))
        : null;
    const headerMatches = gitRepos.filter(
      (r) =>
        r.stem.toLowerCase() === hintLower ||
        r.name.toLowerCase() === hintLower ||
        r.path === hint ||
        (hintExpanded && pathKey(r.resolved) === hintExpanded),
    );
    const res = disambiguate(headerMatches, "header", "high");
    if (res) return res;
  }

  // 2. 文件名精确匹配 (<repo>.patch)
  const cleanBase = cleanPatchFilenameBase(filename);
  const cleanLower = cleanBase.toLowerCase();
  if (cleanLower) {
    const exactMatches = gitRepos.filter(
      (r) => r.stem.toLowerCase() === cleanLower || r.name.toLowerCase() === cleanLower,
    );
    const res = disambiguate(exactMatches, "filename_exact", "high");
    if (res) return res;

    // 3. 文件名前缀匹配 (<repo>--<desc>.patch / <repo>_<desc>.patch / 0001-<repo>-<desc>.patch)
    const strippedNum = cleanLower.replace(/^\d+[-_.]/, "");
    const candidatesToTest =
      strippedNum && strippedNum !== cleanLower ? [cleanLower, strippedNum] : [cleanLower];
    let bestPrefixLen = 0;
    let prefixMatches = [];
    for (const r of gitRepos) {
      const keys = [...new Set([r.stem.toLowerCase(), r.name.toLowerCase()].filter(Boolean))];
      for (const key of keys) {
        const matched = candidatesToTest.some(
          (baseStr) =>
            baseStr === key ||
            baseStr.startsWith(`${key}--`) ||
            baseStr.startsWith(`${key}_`) ||
            baseStr.startsWith(`${key}.`) ||
            baseStr.startsWith(`${key}-`),
        );
        if (!matched) continue;
        if (key.length > bestPrefixLen) {
          bestPrefixLen = key.length;
          prefixMatches = [r];
        } else if (key.length === bestPrefixLen && !prefixMatches.includes(r)) {
          prefixMatches.push(r);
        }
      }
    }
    const prefixRes = disambiguate(prefixMatches, "filename_prefix", "high");
    if (prefixRes) return prefixRes;
  }

  // 4. diff 路径带外层 <stem>/ 前缀（例如 a/<repo>/src/...）
  const firstSegments = [
    ...new Set(
      meta.files
        .map((f) => (f.path && f.path.includes("/") ? f.path.split("/")[0].toLowerCase() : null))
        .filter(Boolean),
    ),
  ];
  if (firstSegments.length === 1 && meta.files.every((f) => f.path && f.path.includes("/"))) {
    const seg = firstSegments[0];
    const diffPrefixMatches = gitRepos.filter((r) => r.stem.toLowerCase() === seg);
    const diffRes = disambiguate(diffPrefixMatches, "diff_prefix", "medium");
    if (diffRes) return diffRes;
  }

  // 5. 按改动文件路径在本地仓库中的重合度兜底识别
  if (meta.existingFiles.length > 0) {
    const overlapScored = gitRepos
      .map((repo) => ({ repo, overlap: probeCandidateOverlap(repo, meta) }))
      .filter((s) => s.overlap.existingHits > 0);
    if (overlapScored.length > 0) {
      overlapScored.sort((a, b) => {
        if (b.overlap.existingHits !== a.overlap.existingHits) {
          return b.overlap.existingHits - a.overlap.existingHits;
        }
        return Number(b.repo.isRecent) - Number(a.repo.isRecent);
      });
      const maxHits = overlapScored[0].overlap.existingHits;
      const ratio = maxHits / meta.existingFiles.length;
      if (ratio >= 0.5) {
        const topGroup = overlapScored
          .filter((s) => s.overlap.existingHits === maxHits)
          .map((s) => s.repo);
        const overlapRes = disambiguate(topGroup, "file_overlap", ratio === 1 ? "medium" : "low");
        if (overlapRes) return overlapRes;
      }
    }
  }

  return {
    status: "unmatched",
    error: "repo_not_matched",
    match_reason: null,
    confidence: "none",
    repo: null,
    strip_level: 1,
    candidates: [],
    meta,
  };
}

export function computePatchSha256(content) {
  const normalized = String(content ?? "").replace(/\r\n/g, "\n");
  return crypto.createHash("sha256").update(normalized, "utf8").digest("hex");
}

function formatLocalTimestamp(iso) {
  const ms = Date.parse(String(iso ?? ""));
  if (!Number.isFinite(ms)) return String(iso ?? "");
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function loadPatchAppliedIndex(logPath) {
  const index = new Map();
  if (!logPath || !fs.existsSync(logPath)) return index;
  let raw;
  try {
    raw = fs.readFileSync(logPath, "utf8");
  } catch {
    return index;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const rec = parseJSON(trimmed);
    if (!rec || typeof rec.repo_dir !== "string" || typeof rec.patch_sha256 !== "string") {
      continue;
    }
    const key = `${pathKey(realpathOrResolved(rec.repo_dir))}\0${rec.patch_sha256}`;
    index.set(key, rec);
  }
  return index;
}

export async function appendPatchAppliedRecord(record, logPath, log = () => {}) {
  try {
    await appendJsonl(logPath, record);
  } catch (err) {
    log("patch_applied_jsonl_append_failed", { error: errorCode(err) });
  }
}

export function findAppliedPatchRecord({ repoDir, content, appliedIndex = null, appliedLogPath }) {
  if (!repoDir || typeof content !== "string") return null;
  const index = appliedIndex ?? loadPatchAppliedIndex(appliedLogPath);
  if (!index || index.size === 0) return null;
  const key = `${pathKey(realpathOrResolved(repoDir))}\0${computePatchSha256(content)}`;
  return index.get(key) ?? null;
}

export async function inspectPatchForRepo({
  repoDir,
  content,
  stripLevel = 1,
  meta = null,
  appliedIndex = null,
  appliedLogPath = null,
  maxBytes = PATCH_DEFAULT_MAX_BYTES,
}) {
  const parsedMeta = meta ?? parsePatchMetadata(content, "", maxBytes);
  if (!parsedMeta.valid) {
    return {
      ok: false,
      status: "invalid_patch",
      can_apply: false,
      error: parsedMeta.error || "invalid_patch",
      strip_level: stripLevel,
      dirty_touched_files: [],
      detail: "补丁内容不是有效的 unified diff / git patch",
    };
  }
  if (parsedMeta.unsafePaths.length > 0) {
    return {
      ok: false,
      status: "unsafe_patch",
      can_apply: false,
      error: "unsafe_patch_path",
      strip_level: stripLevel,
      dirty_touched_files: [],
      detail: `补丁包含不安全路径：${parsedMeta.unsafePaths.join(", ")}`,
    };
  }

  const target = resolveRepoGitTarget(repoDir);
  const wtCheck = await runGitBuffer(
    [...target.gitArgsPrefix, "rev-parse", "--is-inside-work-tree"],
    { cwd: target.workTree },
  );
  if (!wtCheck.ok || wtCheck.stdout.toString("utf8").trim() !== "true") {
    return {
      ok: false,
      status: "not_git_repo",
      can_apply: false,
      error: "not_git_repo",
      strip_level: stripLevel,
      dirty_touched_files: [],
      detail: "目标目录不是常规 Git 工作区（bare 仓库或非 Git 目录不支持直接应用 patch）",
    };
  }

  const applyLineEndingMode = (rawText, mode) => {
    if (mode === "crlf") return String(rawText ?? "").replace(/\r?\n/g, "\r\n");
    if (mode === "lf") return String(rawText ?? "").replace(/\r\n/g, "\n");
    return String(rawText ?? "");
  };
  const altLineEndingMode = content.includes("\r\n") ? "lf" : "crlf";
  const lineEndingModes = ["original", altLineEndingMode];

  const tryCheck = (level, mode = "original") =>
    runGitBuffer([...target.gitArgsPrefix, "apply", "--check", `-p${level}`, "-"], {
      cwd: target.workTree,
      input: applyLineEndingMode(content, mode),
    });

  const appliedRecord = findAppliedPatchRecord({
    repoDir,
    content,
    appliedIndex,
    appliedLogPath,
  });

  let usedStrip = stripLevel === 2 ? 2 : 1;
  let usedLineEndingMode = "original";
  let checkRes = await tryCheck(usedStrip, "original");

  // 若 -p1 失败且补丁所有路径都带外层 <stem>/ 前缀，自动尝试 -p2
  let triedP2 = false;
  if (!checkRes.ok && usedStrip === 1) {
    const stemLower = deriveArchiveStem(repoDir).toLowerCase();
    const allPrefixed =
      parsedMeta.files.length > 0 &&
      parsedMeta.files.every((f) => f.path && f.path.toLowerCase().startsWith(`${stemLower}/`));
    if (allPrefixed) {
      triedP2 = true;
      const p2Res = await tryCheck(2, "original");
      if (p2Res.ok) {
        usedStrip = 2;
        checkRes = p2Res;
      }
    }
  }

  // Windows core.autocrlf=true 工作区常见 LF/CRLF 差异：回退尝试另一种换行符
  if (!checkRes.ok) {
    const altLevels = triedP2 ? [usedStrip, 2] : [usedStrip];
    for (const lvl of altLevels) {
      const altRes = await tryCheck(lvl, altLineEndingMode);
      if (altRes.ok) {
        usedStrip = lvl;
        usedLineEndingMode = altLineEndingMode;
        checkRes = altRes;
        break;
      }
    }
  }

  if (!checkRes.ok) {
    if (appliedRecord) {
      const when = appliedRecord.applied_at
        ? `于 ${formatLocalTimestamp(appliedRecord.applied_at)} `
        : "";
      return {
        ok: false,
        status: "already_applied",
        can_apply: false,
        error: "already_applied",
        strip_level: appliedRecord.strip_level ?? usedStrip,
        dirty_touched_files: [],
        applied_at: appliedRecord.applied_at ?? null,
        applied_source: "history",
        detail: `该补丁已${when}应用到当前仓库（来自本机应用日志），已阻止重复应用。`,
      };
    }
    const reverseLevels = triedP2 ? [usedStrip, 2] : [usedStrip];
    for (const mode of lineEndingModes) {
      const candidateInput = applyLineEndingMode(content, mode);
      for (const revLevel of reverseLevels) {
        const reverseRes = await runGitBuffer(
          [...target.gitArgsPrefix, "apply", "--check", "--reverse", `-p${revLevel}`, "-"],
          { cwd: target.workTree, input: candidateInput },
        );
        if (reverseRes.ok) {
          return {
            ok: false,
            status: "already_applied",
            can_apply: false,
            error: "already_applied",
            strip_level: revLevel,
            dirty_touched_files: [],
            applied_at: null,
            applied_source: "reverse",
            detail: "反向校验通过：该补丁似乎已应用到当前仓库，已阻止重复应用。",
          };
        }
      }
    }
    return {
      ok: false,
      status: "conflict",
      can_apply: false,
      error: "patch_conflict",
      strip_level: usedStrip,
      dirty_touched_files: [],
      detail: checkRes.stderr || checkRes.error || "git apply --check 失败，存在冲突或上下文不匹配",
    };
  }

  const touchedPaths = parsedMeta.files
    .map((f) => {
      const p = f.path;
      if (!p) return null;
      return usedStrip === 2 && p.includes("/") ? p.slice(p.indexOf("/") + 1) : p;
    })
    .filter(Boolean);
  let dirtyTouchedFiles = [];
  if (touchedPaths.length > 0) {
    const stRes = await runGitBuffer(
      [...target.gitArgsPrefix, "status", "--porcelain", "--", ...touchedPaths],
      { cwd: target.workTree },
    );
    if (stRes.ok) {
      dirtyTouchedFiles = stRes.stdout
        .toString("utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    }
  }

  return {
    ok: true,
    status: "clean",
    can_apply: true,
    error: null,
    strip_level: usedStrip,
    line_ending_mode: usedLineEndingMode,
    dirty_touched_files: dirtyTouchedFiles,
    ...(appliedRecord?.applied_at ? { previously_applied_at: appliedRecord.applied_at } : {}),
    detail: "",
  };
}

export async function applyPatchToRepo({
  repoDir,
  content,
  stripLevel = 1,
  meta = null,
  precheck = null,
  appliedIndex = null,
  appliedLogPath = null,
}) {
  const parsedMeta = meta ?? parsePatchMetadata(content);
  const check =
    precheck ??
    (await inspectPatchForRepo({
      repoDir,
      content,
      stripLevel,
      meta: parsedMeta,
      appliedIndex,
      appliedLogPath,
    }));
  if (!check.can_apply) {
    return {
      ok: false,
      applied: false,
      status: 409,
      error: check.error || "patch_conflict",
      detail: check.detail,
      check,
    };
  }

  const effectiveInput =
    check.line_ending_mode === "crlf"
      ? String(content ?? "").replace(/\r?\n/g, "\r\n")
      : check.line_ending_mode === "lf"
        ? String(content ?? "").replace(/\r\n/g, "\n")
        : content;
  const target = resolveRepoGitTarget(repoDir);
  const applyRes = await runGitBuffer(
    [...target.gitArgsPrefix, "apply", `-p${check.strip_level}`, "-"],
    {
      cwd: target.workTree,
      input: effectiveInput,
    },
  );
  if (!applyRes.ok) {
    return {
      ok: false,
      applied: false,
      status: 409,
      error: "patch_apply_failed",
      detail: applyRes.stderr || applyRes.error || "git apply 执行失败",
      check,
    };
  }

  return {
    ok: true,
    applied: true,
    status: 200,
    error: null,
    strip_level: check.strip_level,
    files: parsedMeta.files.map((f) => f.path),
    additions: parsedMeta.additions,
    deletions: parsedMeta.deletions,
    check,
  };
}

export function deleteAllowedPatchFile(
  rawFilePath,
  { scanDirs = PATCH_DEFAULT_SCAN_DIRS, defaultCwd = os.homedir(), platform = process.platform } = {},
) {
  if (typeof rawFilePath !== "string" || !rawFilePath.trim()) {
    return { ok: false, deleted: false, status: 400, error: "empty_file_path", file_path: "" };
  }
  const expanded = expandHomePath(rawFilePath.trim(), defaultCwd, { platform });
  const baseName = path.basename(expanded);
  if (
    !/\.(?:patch|diff)$/i.test(baseName) ||
    (platform === "win32" && baseName.includes(":"))
  ) {
    return {
      ok: false,
      deleted: false,
      status: 403,
      error: "patch_delete_not_allowed",
      file_path: rawFilePath,
    };
  }
  const scanRoots = [];
  for (const dir of scanDirs) {
    const resolved = realpathOrResolved(expandHomePath(dir, defaultCwd, { platform }), { platform });
    if (!scanRoots.includes(resolved)) scanRoots.push(resolved);
  }
  let parentReal;
  try {
    parentReal = fs.realpathSync(path.dirname(expanded));
    if (platform === "win32") parentReal = stripWindowsExtendedPrefix(parentReal);
  } catch {
    return {
      ok: true,
      deleted: false,
      already_missing: true,
      status: 200,
      filename: baseName,
      file_path: rawFilePath,
    };
  }
  const candidateInRealParent = path.join(parentReal, baseName);
  if (!scanRoots.some((root) => isInsideRoot(candidateInRealParent, root, { platform }))) {
    return {
      ok: false,
      deleted: false,
      status: 403,
      error: "patch_delete_not_allowed",
      file_path: rawFilePath,
    };
  }
  let lst;
  try {
    lst = fs.lstatSync(candidateInRealParent);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return {
        ok: true,
        deleted: false,
        already_missing: true,
        status: 200,
        filename: baseName,
        file_path: shortenHomePath(candidateInRealParent),
      };
    }
    return {
      ok: false,
      deleted: false,
      status: 500,
      error: "patch_delete_failed",
      detail: errorCode(err),
      file_path: rawFilePath,
    };
  }
  if (!lst.isFile() && !lst.isSymbolicLink()) {
    return {
      ok: false,
      deleted: false,
      status: 400,
      error: "patch_not_a_file",
      file_path: shortenHomePath(candidateInRealParent),
    };
  }
  if (!lst.isSymbolicLink()) {
    let realFile;
    try {
      realFile = fs.realpathSync(candidateInRealParent);
      if (platform === "win32") realFile = stripWindowsExtendedPrefix(realFile);
    } catch {
      return {
        ok: true,
        deleted: false,
        already_missing: true,
        status: 200,
        filename: baseName,
        file_path: shortenHomePath(candidateInRealParent, { platform }),
      };
    }
    if (!scanRoots.some((root) => isInsideRoot(realFile, root, { platform }))) {
      return {
        ok: false,
        deleted: false,
        status: 403,
        error: "patch_delete_not_allowed",
        file_path: rawFilePath,
      };
    }
  }
  try {
    unlinkWithRetrySync(candidateInRealParent);
    return {
      ok: true,
      deleted: true,
      already_missing: false,
      status: 200,
      filename: baseName,
      file_path: shortenHomePath(candidateInRealParent),
    };
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return {
        ok: true,
        deleted: false,
        already_missing: true,
        status: 200,
        filename: baseName,
        file_path: shortenHomePath(candidateInRealParent),
      };
    }
    return {
      ok: false,
      deleted: false,
      status: 500,
      error: "patch_delete_failed",
      detail: errorCode(err),
      file_path: shortenHomePath(candidateInRealParent),
    };
  }
}

// ---------------------------------------------------------------------------
// 终端启动器
// ---------------------------------------------------------------------------

const TERMINAL_DIR_ARG_BUILDERS = {
  ghostty: (dir) => [`--working-directory=${dir}`],
  kitty: (dir) => ["--directory", dir],
  alacritty: (dir) => ["--working-directory", dir],
  foot: (dir) => ["--working-directory", dir],
  wezterm: (dir) => ["start", "--cwd", dir],
  konsole: (dir) => ["--workdir", dir],
  "gnome-terminal": (dir) => ["--working-directory", dir],
  "xfce4-terminal": (dir) => ["--working-directory", dir],
  tilix: (dir) => ["--working-directory", dir],
  terminator: (dir) => ["--working-directory", dir],
};

const LINUX_FALLBACK_TERMINALS = [
  "xdg-terminal-exec",
  "x-terminal-emulator",
  "ghostty",
  "kitty",
  "alacritty",
  "foot",
  "wezterm",
  "konsole",
  "gnome-terminal",
  "xfce4-terminal",
  "tilix",
  "terminator",
  "lxterminal",
  "xterm",
];

function splitCommandTokens(rawCmd) {
  const tokens = [];
  const re = /"([^"]+)"|'([^']+)'|(\S+)/g;
  let match;
  while ((match = re.exec(String(rawCmd ?? ""))) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3]);
  }
  return tokens;
}

function buildTerminalLaunchForCommand(rawCmd, repoDir, whichFn) {
  const parts = splitCommandTokens(String(rawCmd ?? "").trim());
  if (parts.length === 0) return null;
  const bin = parts[0];
  const extraArgs = parts.slice(1);
  const resolved = whichFn(bin);
  if (!resolved) return null;
  const base = path.basename(resolved).toLowerCase();
  const dirBuilder = TERMINAL_DIR_ARG_BUILDERS[base];
  const dirArgs = extraArgs.length === 0 && dirBuilder ? dirBuilder(repoDir) : [];
  return {
    terminal: base,
    command: resolved,
    args: [...extraArgs, ...dirArgs],
  };
}

export function resolveTerminalLaunch(
  repoDir,
  { platform = process.platform, env = process.env, which = null } = {},
) {
  const whichFn = which ?? ((cmd) => findExecutableInPath(cmd, { env, platform }));
  const explicitCmd =
    typeof env?.OPEN_TERMINAL_CMD === "string" ? env.OPEN_TERMINAL_CMD.trim() : "";
  if (explicitCmd) {
    return buildTerminalLaunchForCommand(explicitCmd, repoDir, whichFn);
  }
  if (platform === "darwin") {
    return {
      terminal: "Terminal",
      command: "open",
      args: ["-a", "Terminal", repoDir],
    };
  }
  if (platform === "win32") {
    const wt = whichFn("wt.exe");
    if (wt) {
      return { terminal: "wt.exe", command: wt, args: ["-d", repoDir] };
    }
    return {
      terminal: "cmd.exe",
      command: "cmd.exe",
      args: ["/c", "start", "", "cmd.exe"],
      windowsHide: true,
    };
  }
  const envTerminal = typeof env?.TERMINAL === "string" ? env.TERMINAL.trim() : "";
  if (envTerminal) {
    const fromEnv = buildTerminalLaunchForCommand(envTerminal, repoDir, whichFn);
    if (fromEnv) return fromEnv;
  }
  for (const name of LINUX_FALLBACK_TERMINALS) {
    const resolved = whichFn(name);
    if (!resolved) continue;
    const base = path.basename(resolved).toLowerCase();
    const dirBuilder = TERMINAL_DIR_ARG_BUILDERS[base];
    return {
      terminal: base,
      command: resolved,
      args: dirBuilder ? dirBuilder(repoDir) : [],
    };
  }
  return null;
}

function buildTerminalEnv(baseEnv = process.env, platform = process.platform) {
  const env = { ...baseEnv };
  if (platform === "linux" && !env.WAYLAND_DISPLAY && !env.DISPLAY && env.XDG_RUNTIME_DIR) {
    try {
      const entries = fs.readdirSync(env.XDG_RUNTIME_DIR);
      const waylandSock = entries.filter((e) => /^wayland-\d+$/.test(e)).sort()[0];
      if (waylandSock) env.WAYLAND_DISPLAY = waylandSock;
    } catch {
      /* ignore */
    }
  }
  return env;
}

export function openTerminalInDir(repoDir, opts = {}) {
  const launch = resolveTerminalLaunch(repoDir, opts);
  if (!launch) {
    return Promise.resolve({
      ok: false,
      error: "terminal_not_found",
      detail: "未找到可用的默认终端程序（可设置 TERMINAL 或 OPEN_TERMINAL_CMD 环境变量）",
    });
  }
  const spawnEnv = buildTerminalEnv(opts.env ?? process.env, opts.platform ?? process.platform);
  return new Promise((resolve) => {
    let settled = false;
    const done = (payload) => {
      if (settled) return;
      settled = true;
      resolve(payload);
    };
    let child;
    try {
      const targetPlatform = opts.platform ?? process.platform;
      const isWinBatch =
        targetPlatform === "win32" && /\.(?:cmd|bat)$/i.test(String(launch.command ?? ""));
      const quoteCmdArg = (arg) => `"${String(arg ?? "").replace(/"/g, '""')}"`;
      const spawnCmd = isWinBatch
        ? getEnvValueCaseInsensitive(spawnEnv, "ComSpec", targetPlatform) || "cmd.exe"
        : launch.command;
      const spawnArgs = isWinBatch
        ? ["/d", "/s", "/c", `"${[launch.command, ...launch.args].map(quoteCmdArg).join(" ")}"`]
        : launch.args;
      child = spawn(spawnCmd, spawnArgs, {
        cwd: repoDir,
        env: spawnEnv,
        detached: targetPlatform !== "win32",
        windowsHide: Boolean(launch.windowsHide),
        ...(isWinBatch ? { windowsVerbatimArguments: true } : {}),
        stdio: "ignore",
      });
    } catch (err) {
      done({
        ok: false,
        error: "terminal_launch_failed",
        terminal: launch.terminal,
        detail: errorCode(err),
      });
      return;
    }
    child.once("error", (err) => {
      done({
        ok: false,
        error: "terminal_launch_failed",
        terminal: launch.terminal,
        detail: errorCode(err),
      });
    });
    child.once("spawn", () => {
      try {
        child.unref();
      } catch {
        /* ignore */
      }
      done({
        ok: true,
        terminal: launch.terminal,
        command: launch.command,
        pid: child.pid ?? null,
      });
    });
  });
}

// ---------------------------------------------------------------------------
// 模块注册
// ---------------------------------------------------------------------------

export default {
  name: "patch-apply",
  order: 40,
  register(ctx) {
    const env = ctx.config.env;
    const platform = ctx.config.platform ?? process.platform;
    const explicitScanDirs = parsePathListEnv(env.PATCH_SCAN_DIRS, [], { platform });
    const maxBytes = clampInt(
      env.PATCH_MAX_BYTES,
      64 * 1024,
      50 * 1024 * 1024,
      PATCH_DEFAULT_MAX_BYTES,
    );
    const appliedLogPath = ctx.config.patchAppliedJsonlPath;
    const defaultCwd = ctx.config.defaultCwd;
    let cachedDefaultScanDirs = null;
    let cachedDefaultScanDirsAt = 0;

    function getScanDirs() {
      if (explicitScanDirs.length > 0) return explicitScanDirs;
      const now = Date.now();
      if (!cachedDefaultScanDirs || now - cachedDefaultScanDirsAt > WINDOWS_SCAN_DIRS_CACHE_TTL_MS) {
        cachedDefaultScanDirs = resolveDefaultPatchScanDirs({ platform, env });
        cachedDefaultScanDirsAt = now;
      }
      return cachedDefaultScanDirs;
    }

    function allowedPatchFileRoots(scanDirs = getScanDirs()) {
      const repoCfg = ctx.repos.getConfig();
      const roots = [...repoCfg.allowedRoots];
      for (const dir of scanDirs) {
        const resolved = realpathOrResolved(expandHomePath(dir, defaultCwd, { platform }), {
          platform,
        });
        if (!roots.includes(resolved)) roots.push(resolved);
      }
      return roots;
    }

    function readAllowedPatchFile(rawFilePath) {
      if (typeof rawFilePath !== "string" || !rawFilePath.trim()) {
        return { ok: false, status: 400, error: "empty_file_path" };
      }
      const expanded = expandHomePath(rawFilePath, defaultCwd, { platform });
      let realFile;
      try {
        realFile = fs.realpathSync(expanded);
        if (platform === "win32") realFile = stripWindowsExtendedPrefix(realFile);
      } catch {
        return { ok: false, status: 404, error: "patch_file_not_found", file_path: rawFilePath };
      }
      const roots = allowedPatchFileRoots();
      const allowedByRoot = roots.some((root) => isInsideRoot(realFile, root, { platform }));
      const allowedByDrive =
        Boolean(ctx.config.packAllowNonSystemDrives) &&
        isWindowsNonSystemDrivePath(realFile, { env, platform, fallbackPath: defaultCwd });
      if (!allowedByRoot && !allowedByDrive) {
        return { ok: false, status: 403, error: "patch_file_not_allowed", file_path: rawFilePath };
      }
      let st;
      try {
        st = fs.statSync(realFile);
      } catch {
        return { ok: false, status: 404, error: "patch_file_not_found", file_path: rawFilePath };
      }
      if (!st.isFile()) {
        return { ok: false, status: 400, error: "patch_not_a_file", file_path: rawFilePath };
      }
      if (st.size > maxBytes) {
        return { ok: false, status: 413, error: "patch_too_large", file_path: rawFilePath };
      }
      try {
        const content = fs.readFileSync(realFile, "utf8");
        return {
          ok: true,
          filename: path.basename(realFile),
          file_path: shortenHomePath(realFile, { platform }),
          resolved_file: realFile,
          size: st.size,
          mtime_ms: st.mtimeMs,
          content,
        };
      } catch (err) {
        return { ok: false, status: 500, error: "patch_read_failed", detail: errorCode(err) };
      }
    }

    function scanPatchFilesInDirs(scanDirs = getScanDirs()) {
      const found = [];
      const seen = new Set();
      for (const dir of scanDirs) {
        const expanded = expandHomePath(dir, defaultCwd, { platform });
        let entries;
        try {
          entries = fs.readdirSync(expanded, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const ent of entries) {
          if (!ent.isFile() && !ent.isSymbolicLink()) continue;
          if (!/\.(?:patch|diff)$/i.test(ent.name)) continue;
          const full = path.join(expanded, ent.name);
          let real;
          let st;
          try {
            real = fs.realpathSync(full);
            if (platform === "win32") real = stripWindowsExtendedPrefix(real);
            st = fs.statSync(real);
          } catch {
            continue;
          }
          const realKey = pathKey(real, platform);
          if (!st.isFile() || seen.has(realKey)) continue;
          seen.add(realKey);
          found.push({
            filename: ent.name,
            file_path: shortenHomePath(real, { platform }),
            resolved: real,
            size: st.size,
            mtime_ms: st.mtimeMs,
          });
        }
      }
      found.sort((a, b) => b.mtime_ms - a.mtime_ms);
      return found.slice(0, PATCH_SCAN_MAX_FILES);
    }

    async function inspectSinglePatchItem(item, { repos, recentPacks, appliedIndex = null }) {
      let filename = typeof item?.filename === "string" ? item.filename.trim() : "";
      let content = typeof item?.content === "string" ? item.content : null;
      let filePath = typeof item?.file_path === "string" ? item.file_path.trim() : "";
      let size = content !== null ? Buffer.byteLength(content, "utf8") : 0;
      let mtimeMs = typeof item?.mtime_ms === "number" ? item.mtime_ms : null;

      if (content === null && filePath) {
        const loaded = readAllowedPatchFile(filePath);
        if (!loaded.ok) {
          return {
            filename: filename || path.basename(filePath),
            file_path: filePath,
            size: 0,
            mtime_ms: mtimeMs,
            match_status: "read_error",
            match_reason: null,
            repo: null,
            candidates: [],
            strip_level: 1,
            summary: { files: [], additions: 0, deletions: 0, hunks: 0 },
            check: {
              ok: false,
              status: "read_error",
              can_apply: false,
              error: loaded.error,
              dirty_touched_files: [],
              detail: loaded.detail || loaded.error,
            },
          };
        }
        filename = filename || loaded.filename;
        content = loaded.content;
        filePath = loaded.file_path;
        size = loaded.size;
        mtimeMs = loaded.mtime_ms;
      }

      const explicitRepoPath = typeof item?.repo_path === "string" ? item.repo_path.trim() : "";
      let match;
      if (explicitRepoPath) {
        const meta = parsePatchMetadata(content ?? "", filename, maxBytes);
        const repoCheck = ctx.repos.resolvePackPath(explicitRepoPath);
        if (!repoCheck.ok) {
          return {
            filename,
            file_path: filePath || null,
            size,
            mtime_ms: mtimeMs,
            match_status: "invalid_repo",
            match_reason: "manual",
            repo: null,
            candidates: [],
            strip_level: 1,
            summary: {
              files: meta.files.map((f) => f.path),
              additions: meta.additions,
              deletions: meta.deletions,
              hunks: meta.hunks,
            },
            check: {
              ok: false,
              status: "invalid_repo",
              can_apply: false,
              error: repoCheck.error,
              dirty_touched_files: [],
              detail: `指定仓库路径无效：${repoCheck.error}`,
            },
          };
        }
        const repoKey = pathKey(repoCheck.cwd);
        const matchedCandidate =
          repos.find((r) => pathKey(r.resolved) === repoKey) ??
          ctx.repos.inspectRepoCandidate(repoCheck.cwd);
        const overlap = meta.valid
          ? probeCandidateOverlap(
              { ...matchedCandidate, stem: deriveArchiveStem(repoCheck.cwd) },
              meta,
            )
          : { stripLevel: 1 };
        match = {
          status: meta.valid
            ? meta.unsafePaths.length > 0
              ? "unsafe_patch"
              : "matched"
            : "invalid_patch",
          error: meta.valid
            ? meta.unsafePaths.length > 0
              ? "unsafe_patch_path"
              : null
            : meta.error,
          match_reason: "manual",
          confidence: "high",
          repo: formatRepoSummary({
            ...matchedCandidate,
            stem: deriveArchiveStem(repoCheck.cwd),
          }),
          strip_level: overlap.stripLevel,
          candidates: [],
          meta,
        };
      } else {
        match = identifyPatchTarget({
          filename,
          content: content ?? "",
          candidates: repos,
          recentPacks,
          defaultCwd,
          maxBytes,
        });
      }

      let check;
      if (match.status === "matched" && match.repo?.resolved) {
        const gitTarget = resolveRepoGitTarget(match.repo.resolved, { platform });
        const wtAllowed = gitTarget.isDetachedWorktree
          ? ctx.repos.resolvePackPath(gitTarget.workTree)
          : { ok: true };
        if (!wtAllowed.ok) {
          check = {
            ok: false,
            status: "invalid_repo",
            can_apply: false,
            error: wtAllowed.error,
            strip_level: match.strip_level,
            dirty_touched_files: [],
            detail: `仓库工作区路径不在允许范围内：${wtAllowed.error}`,
          };
        } else {
          check = await inspectPatchForRepo({
            repoDir: match.repo.resolved,
            content: content ?? "",
            stripLevel: match.strip_level,
            meta: match.meta,
            appliedIndex,
            appliedLogPath,
            maxBytes,
          });
        }
      } else {
        check = {
          ok: false,
          status: match.status,
          can_apply: false,
          error: match.error || match.status,
          strip_level: match.strip_level,
          dirty_touched_files: [],
          detail:
            match.status === "ambiguous"
              ? `匹配到多个候选仓库（${match.candidates.map((c) => c.name).join("、")}），请手动指定目标仓库`
              : match.status === "unmatched"
                ? "未能自动识别对应仓库，请手动选择目标仓库"
                : match.status === "unsafe_patch"
                  ? `补丁包含不安全路径：${(match.unsafe_paths || []).join(", ")}`
                  : "补丁格式无效",
        };
      }

      return {
        filename,
        file_path: filePath || null,
        size,
        mtime_ms: mtimeMs,
        match_status: match.status,
        match_reason: match.match_reason,
        confidence: match.confidence,
        repo: match.repo,
        candidates: match.candidates,
        strip_level: check.strip_level ?? match.strip_level,
        summary: {
          files: match.meta.files.map((f) => f.path),
          additions: match.meta.additions,
          deletions: match.meta.deletions,
          hunks: match.meta.hunks,
        },
        check,
      };
    }

    ctx.registerHealth("patch_apply", () => ({
      endpoints: [
        "/api/patches/downloads",
        "/api/patches/inspect",
        "/api/patches/apply",
        "/api/patches/delete",
        "/api/patches/make-all",
        "/api/patches/open-terminal",
      ],
      scan_dirs: getScanDirs(),
      max_bytes: maxBytes,
      applied_jsonl: appliedLogPath,
    }));

    ctx.addRoute(
      "GET",
      "/api/patches/downloads",
      async (req, res) => {
        const listing = ctx.repos.listAvailableRepos();
        const recentPacks = ctx.repos.loadRecentPacks();
        const appliedIndex = loadPatchAppliedIndex(appliedLogPath);
        const gitRepos = listing.items
          .filter((i) => i.exists && i.is_git && !i.is_bare_git)
          .map((r) => formatRepoSummary({ ...r, stem: deriveArchiveStem(r.resolved) }));
        const activeScanDirs = getScanDirs();
        const scanned = scanPatchFilesInDirs(activeScanDirs);
        const patches = [];
        for (const file of scanned) {
          const inspected = await inspectSinglePatchItem(
            { filename: file.filename, file_path: file.file_path, mtime_ms: file.mtime_ms },
            { repos: listing.items, recentPacks, appliedIndex },
          );
          patches.push(inspected);
        }
        ctx.http.sendJSON(res, 200, {
          ok: true,
          scan_dirs: activeScanDirs.map((d) =>
            shortenHomePath(expandHomePath(d, defaultCwd, { platform }), { platform }),
          ),
          patches,
          repos: gitRepos,
        });
      },
      { auth: true },
    );

    ctx.addRoute(
      "POST",
      "/api/patches/inspect",
      async (req, res) => {
        const parsed = await ctx.http.readJsonBody(req, maxBytes * 2);
        if (!parsed.ok) {
          ctx.http.sendJSON(res, parsed.status, { ok: false, error: parsed.error });
          return;
        }
        const body = parsed.body;
        const items = Array.isArray(body?.patches)
          ? body.patches
          : body?.filename || body?.content || body?.file_path
            ? [body]
            : [];
        if (items.length === 0) {
          ctx.http.sendJSON(res, 400, { ok: false, error: "empty_patches" });
          return;
        }
        const listing = ctx.repos.listAvailableRepos();
        const recentPacks = ctx.repos.loadRecentPacks();
        const appliedIndex = loadPatchAppliedIndex(appliedLogPath);
        const gitRepos = listing.items
          .filter((i) => i.exists && i.is_git && !i.is_bare_git)
          .map((r) => formatRepoSummary({ ...r, stem: deriveArchiveStem(r.resolved) }));
        const results = [];
        for (const item of items) {
          results.push(
            await inspectSinglePatchItem(item, { repos: listing.items, recentPacks, appliedIndex }),
          );
        }
        ctx.http.sendJSON(res, 200, { ok: true, results, repos: gitRepos });
      },
      { auth: true },
    );

    ctx.addRoute(
      "POST",
      "/api/patches/apply",
      async (req, res) => {
        const parsed = await ctx.http.readJsonBody(req, maxBytes * 2);
        if (!parsed.ok) {
          ctx.http.sendJSON(res, parsed.status, { ok: false, error: parsed.error });
          return;
        }
        const body = parsed.body;
        const items = Array.isArray(body?.patches)
          ? body.patches
          : body?.filename || body?.content || body?.file_path
            ? [body]
            : [];
        if (items.length === 0) {
          ctx.http.sendJSON(res, 400, { ok: false, error: "empty_patches" });
          return;
        }

        const listing = ctx.repos.listAvailableRepos();
        const recentPacks = ctx.repos.loadRecentPacks();
        const appliedIndex = loadPatchAppliedIndex(appliedLogPath);
        const results = [];
        let appliedCount = 0;
        let blockedCount = 0;

        for (const item of items) {
          let content = typeof item?.content === "string" ? item.content : null;
          let inspectItem = item;
          if (content === null && typeof item?.file_path === "string" && item.file_path.trim()) {
            const loaded = readAllowedPatchFile(item.file_path);
            if (loaded.ok) {
              content = loaded.content;
              inspectItem = {
                ...item,
                filename: item.filename || loaded.filename,
                file_path: loaded.file_path,
                content,
                mtime_ms: item.mtime_ms ?? loaded.mtime_ms,
              };
            }
          }

          const inspected = await inspectSinglePatchItem(inspectItem, {
            repos: listing.items,
            recentPacks,
            appliedIndex,
          });
          if (!inspected.check?.can_apply || !inspected.repo?.resolved || content === null) {
            blockedCount += 1;
            ctx.log("patch_apply_blocked", {
              filename: inspected.filename,
              repo: inspected.repo?.path ?? null,
              error: inspected.check?.error ?? "blocked",
            });
            results.push({
              ...inspected,
              applied: false,
              blocked: true,
              error: inspected.check?.error ?? "patch_blocked",
              detail: inspected.check?.detail ?? "补丁校验未通过，已阻止应用",
            });
            continue;
          }

          const applied = await applyPatchToRepo({
            repoDir: inspected.repo.resolved,
            content,
            stripLevel: inspected.strip_level,
            precheck: inspected.check,
            appliedIndex,
            appliedLogPath,
          });
          if (!applied.ok) {
            blockedCount += 1;
            ctx.log("patch_apply_blocked", {
              filename: inspected.filename,
              repo: inspected.repo.path,
              error: applied.error,
            });
            results.push({
              ...inspected,
              applied: false,
              blocked: true,
              error: applied.error,
              detail: applied.detail,
              check: applied.check ?? inspected.check,
            });
            continue;
          }

          appliedCount += 1;
          const appliedRecord = {
            applied_at: new Date().toISOString(),
            patch_sha256: computePatchSha256(content),
            repo_dir: realpathOrResolved(inspected.repo.resolved),
            repo_path: inspected.repo.path,
            repo_name: inspected.repo.name,
            filename: inspected.filename,
            file_path: inspected.file_path ?? null,
            strip_level: applied.strip_level,
            files: applied.files,
            additions: applied.additions,
            deletions: applied.deletions,
          };
          await appendPatchAppliedRecord(appliedRecord, appliedLogPath, ctx.log);
          appliedIndex.set(`${pathKey(appliedRecord.repo_dir)}\0${appliedRecord.patch_sha256}`, appliedRecord);
          ctx.log("patch_applied", {
            filename: inspected.filename,
            repo: inspected.repo.path,
            files: applied.files.length,
            strip_level: applied.strip_level,
            patch_sha256: appliedRecord.patch_sha256.slice(0, 12),
          });
          const refreshedRepo = inspected.repo
            ? {
                ...inspected.repo,
                has_make_all: hasMakeAllTarget(
                  resolveRepoGitTarget(inspected.repo.resolved, { platform }).workTree,
                ),
              }
            : inspected.repo;
          results.push({
            ...inspected,
            repo: refreshedRepo,
            applied: true,
            applied_at: appliedRecord.applied_at,
            blocked: false,
            error: null,
            detail: "",
            strip_level: applied.strip_level,
          });
        }

        const allApplied = blockedCount === 0 && appliedCount > 0;
        ctx.http.sendJSON(res, blockedCount > 0 ? 409 : 200, {
          ok: allApplied,
          applied_count: appliedCount,
          blocked_count: blockedCount,
          error: blockedCount > 0 ? "patch_blocked" : null,
          results,
        });
      },
      { auth: true },
    );

    ctx.addRoute(
      "POST",
      "/api/patches/delete",
      async (req, res) => {
        const parsed = await ctx.http.readJsonBody(req, 256 * 1024);
        if (!parsed.ok) {
          ctx.http.sendJSON(res, parsed.status, { ok: false, error: parsed.error });
          return;
        }
        const body = parsed.body;
        const rawPaths = [];
        if (Array.isArray(body?.file_paths)) {
          for (const fp of body.file_paths) rawPaths.push(fp);
        } else if (Array.isArray(body?.patches)) {
          for (const item of body.patches) {
            if (typeof item === "string") rawPaths.push(item);
            else if (item && typeof item.file_path === "string") rawPaths.push(item.file_path);
          }
        } else if (typeof body?.file_path === "string") {
          rawPaths.push(body.file_path);
        }
        const uniquePaths = [
          ...new Set(rawPaths.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean)),
        ];
        if (uniquePaths.length === 0) {
          ctx.http.sendJSON(res, 400, { ok: false, error: "empty_file_paths" });
          return;
        }
        const activeScanDirs = getScanDirs();
        const results = uniquePaths.map((fp) =>
          deleteAllowedPatchFile(fp, { scanDirs: activeScanDirs, defaultCwd, platform }),
        );
        const deletedCount = results.filter((r) => r.deleted).length;
        const missingCount = results.filter((r) => r.already_missing).length;
        const failedCount = results.filter((r) => !r.ok).length;
        if (deletedCount > 0 || failedCount > 0) {
          ctx.log("patch_deleted", {
            deleted_count: deletedCount,
            missing_count: missingCount,
            failed_count: failedCount,
          });
        }
        const status =
          failedCount === 0
            ? 200
            : deletedCount > 0 || missingCount > 0
              ? 207
              : results[0]?.status || 400;
        ctx.http.sendJSON(res, status, {
          ok: failedCount === 0,
          deleted_count: deletedCount,
          missing_count: missingCount,
          failed_count: failedCount,
          error:
            failedCount > 0 ? results.find((r) => !r.ok)?.error || "patch_delete_failed" : null,
          results,
        });
      },
      { auth: true },
    );

    ctx.addRoute(
      "POST",
      "/api/patches/make-all",
      async (req, res) => {
        const parsed = await ctx.http.readJsonBody(req, 64 * 1024);
        if (!parsed.ok) {
          ctx.http.sendJSON(res, parsed.status, { ok: false, error: parsed.error });
          return;
        }
        const rawRepoPath =
          typeof parsed.body?.repo_path === "string" ? parsed.body.repo_path.trim() : "";
        if (!rawRepoPath) {
          ctx.http.sendJSON(res, 400, { ok: false, error: "empty_repo_path" });
          return;
        }
        const repoCheck = ctx.repos.resolvePackPath(rawRepoPath);
        if (!repoCheck.ok) {
          ctx.http.sendJSON(res, repoCheck.error === "cwd_not_allowed" ? 403 : 400, {
            ok: false,
            error: repoCheck.error,
            detail: `项目路径无效：${repoCheck.error}`,
          });
          return;
        }
        const gitTarget = resolveRepoGitTarget(repoCheck.cwd, { platform });
        let effectiveCwd = repoCheck.cwd;
        if (gitTarget.isDetachedWorktree && gitTarget.workTree) {
          const wtAllowed = ctx.repos.resolvePackPath(gitTarget.workTree);
          if (!wtAllowed.ok) {
            ctx.http.sendJSON(res, wtAllowed.error === "cwd_not_allowed" ? 403 : 400, {
              ok: false,
              error: wtAllowed.error,
              detail: `仓库工作区路径无效：${wtAllowed.error}`,
            });
            return;
          }
          effectiveCwd = wtAllowed.cwd;
        }
        if (!hasMakeAllTarget(effectiveCwd)) {
          ctx.http.sendJSON(res, 400, {
            ok: false,
            error: "no_make_all",
            detail: "项目不存在 Makefile 或不支持 make all",
          });
          return;
        }

        const shellInfo = resolveExecShell({ platform, env });
        if (shellInfo.kind !== "posix" && !findExecutableInPath("make", { env, platform })) {
          ctx.http.sendJSON(res, 400, {
            ok: false,
            error: "make_not_found",
            detail: "未在 PATH 中找到 make，请先安装 GNU make 后再执行 make all",
          });
          return;
        }

        const execService = ctx.getService("exec");
        const execCfg = execService?.getConfig ? execService.getConfig() : null;
        const defaultTimeout = execCfg?.timeoutMs ?? MAKE_DEFAULT_TIMEOUT_MS;
        const maxTimeout = execCfg?.maxTimeoutMs ?? MAKE_MAX_TIMEOUT_MS;
        const timeoutMs = clampInt(parsed.body?.timeout_ms, 5000, maxTimeout, defaultTimeout);
        const runCmd = execService?.runCommand
          ? execService.runCommand
          : (opts) => runShellCommand({ ...opts, env, platform });
        const result = await runCmd({
          command: "make all",
          cwd: effectiveCwd,
          timeoutMs,
        });
        const passed = Boolean(result.ok && result.exit_code === 0 && !result.timed_out);
        ctx.log("patch_make_all", {
          repo: shortenHomePath(repoCheck.cwd),
          passed,
          exit_code: result.exit_code ?? null,
          timed_out: Boolean(result.timed_out),
          duration_ms: result.duration_ms,
        });
        ctx.http.sendJSON(res, 200, {
          ok: true,
          passed,
          repo_path: shortenHomePath(repoCheck.cwd),
          exit_code: result.exit_code ?? null,
          signal: result.signal ?? null,
          timed_out: Boolean(result.timed_out),
          duration_ms: result.duration_ms,
          stdout: result.stdout ?? "",
          stderr: result.stderr ?? "",
          truncated: Boolean(result.truncated),
          error: result.ok ? null : (result.error ?? "spawn_failed"),
          detail: result.detail ?? "",
        });
      },
      { auth: true },
    );

    ctx.addRoute(
      "POST",
      "/api/patches/open-terminal",
      async (req, res) => {
        const parsed = await ctx.http.readJsonBody(req, 64 * 1024);
        if (!parsed.ok) {
          ctx.http.sendJSON(res, parsed.status, { ok: false, error: parsed.error });
          return;
        }
        const rawRepoPath =
          typeof parsed.body?.repo_path === "string" ? parsed.body.repo_path.trim() : "";
        if (!rawRepoPath) {
          ctx.http.sendJSON(res, 400, { ok: false, error: "empty_repo_path" });
          return;
        }
        const repoCheck = ctx.repos.resolvePackPath(rawRepoPath);
        if (!repoCheck.ok) {
          ctx.http.sendJSON(res, repoCheck.error === "cwd_not_allowed" ? 403 : 400, {
            ok: false,
            error: repoCheck.error,
            detail: `项目路径无效：${repoCheck.error}`,
          });
          return;
        }
        const gitTarget = resolveRepoGitTarget(repoCheck.cwd, { platform });
        let effectiveCwd = repoCheck.cwd;
        if (gitTarget.isDetachedWorktree && gitTarget.workTree) {
          const wtAllowed = ctx.repos.resolvePackPath(gitTarget.workTree);
          if (!wtAllowed.ok) {
            ctx.http.sendJSON(res, wtAllowed.error === "cwd_not_allowed" ? 403 : 400, {
              ok: false,
              error: wtAllowed.error,
              detail: `仓库工作区路径无效：${wtAllowed.error}`,
            });
            return;
          }
          effectiveCwd = wtAllowed.cwd;
        }
        const launched = await openTerminalInDir(effectiveCwd, { env, platform });
        ctx.log("patch_open_terminal", {
          repo: shortenHomePath(effectiveCwd),
          ok: launched.ok,
          terminal: launched.terminal ?? null,
          error: launched.ok ? null : launched.error,
        });
        ctx.http.sendJSON(res, launched.ok ? 200 : 500, {
          ...launched,
          repo_path: shortenHomePath(effectiveCwd),
        });
      },
      { auth: true },
    );
  },
};
