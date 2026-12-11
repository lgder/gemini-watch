import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PACK_DEFAULT_SCAN_ROOTS,
  errorCode,
  expandHomePath,
  pathKey,
  realpathOrResolved,
  resolveDirInsideRoots,
  shortenHomePath,
} from "./config.mjs";
import { writeJsonAtomic } from "./storage.mjs";

export const RECENT_PACKS_MAX = 40;
export const RECENT_REPOS_DISPLAY_MAX = 10;

export const DEFAULT_PACK_PRESETS = [
  { group: "repo", name: "spine", path: "~/repo/spine" },
  { group: "repo", name: "envproxy", path: "~/repo/envproxy" },
  { group: "repo", name: "nfs-msg-notify-e2e", path: "~/repo/nfs-msg-notify-e2e" },
  { group: "repo", name: "ai-coding", path: "~/repo/ai-coding" },
  { group: "repo", name: "gemini-watch", path: "~/repo/gemini-watch" },
  { group: "repo", name: "Waifuland", path: "~/repo/Waifuland" },
  { group: "drive", name: "fs-extra", path: "~/kworkspace/src/wps.cn/drive/fs-extra" },
  { group: "drive", name: "lib", path: "~/kworkspace/src/wps.cn/drive/lib" },
  { group: "drive", name: "roaming", path: "~/kworkspace/src/wps.cn/drive/roaming" },
  { group: "drive", name: "nfs-msg-notify", path: "~/kworkspace/src/wps.cn/drive/nfs-msg-notify" },
  { group: "drive", name: "core", path: "~/kworkspace/src/wps.cn/drive/core" },
  { group: "drive", name: "i18n", path: "~/kworkspace/src/wps.cn/drive/i18n" },
  { group: "other", name: "img-gen", path: "~/Pictures/img-gen" },
  { group: "other", name: "yadm (repo.git)", path: "~/.local/share/yadm/repo.git" },
];

export function deriveArchiveStem(repoPath) {
  const normalized = path.resolve(repoPath);
  const base = path.basename(normalized);
  let stem = base;
  if (base === "repo.git" || base === ".git") {
    const parent = path.basename(path.dirname(normalized));
    if (parent && parent !== path.sep) stem = parent;
  }
  stem = stem
    .replace(/\.git$/i, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return stem || "repo";
}

function unquoteGitConfigValue(raw) {
  let out = "";
  let inQuotes = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (!inQuotes && (ch === "#" || ch === ";")) break;
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (ch === "\\" && inQuotes && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === "n") out += "\n";
      else if (next === "t") out += "\t";
      else if (next === "b") out += "\b";
      else out += next;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.trim();
}

export function parseGitConfigCore(configText) {
  let inCore = false;
  let bare = null;
  let worktree = null;
  for (const rawLine of String(configText ?? "").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    if (trimmed.startsWith("[")) {
      const closeIdx = trimmed.indexOf("]");
      if (closeIdx > 1) {
        const header = trimmed.slice(1, closeIdx).trim();
        inCore = header.toLowerCase() === "core";
      } else {
        inCore = false;
      }
      continue;
    }
    if (!inCore) continue;
    const eqIdx = rawLine.indexOf("=");
    if (eqIdx < 0) continue;
    const key = rawLine.slice(0, eqIdx).trim().toLowerCase();
    const val = unquoteGitConfigValue(rawLine.slice(eqIdx + 1));
    if (key === "bare") {
      const lower = val.toLowerCase();
      if (lower === "true" || lower === "yes" || lower === "on" || lower === "1") bare = true;
      else if (lower === "false" || lower === "no" || lower === "off" || lower === "0") bare = false;
    } else if (key === "worktree") {
      worktree = val || null;
    }
  }
  return { bare, worktree };
}

export function resolveGitRepoContext(
  repoDir,
  { platform = process.platform, homeDir = os.homedir() } = {},
) {
  const resolved = realpathOrResolved(repoDir, { platform });
  try {
    if (!fs.statSync(resolved).isDirectory()) {
      return {
        kind: "none",
        isGit: false,
        isBareGit: false,
        isDetachedWorktree: false,
        gitDir: null,
        workTree: null,
      };
    }
  } catch {
    return {
      kind: "none",
      isGit: false,
      isBareGit: false,
      isDetachedWorktree: false,
      gitDir: null,
      workTree: null,
    };
  }

  if (fs.existsSync(path.join(resolved, ".git"))) {
    return {
      kind: "git",
      isGit: true,
      isBareGit: false,
      isDetachedWorktree: false,
      gitDir: null,
      workTree: resolved,
    };
  }

  const looksLikeGitDir =
    fs.existsSync(path.join(resolved, "HEAD")) && fs.existsSync(path.join(resolved, "objects"));
  if (looksLikeGitDir) {
    let core = { bare: null, worktree: null };
    try {
      const cfg = fs.readFileSync(path.join(resolved, "config"), "utf8");
      core = parseGitConfigCore(cfg);
    } catch {
      /* ignore missing/unreadable config */
    }
    if (core.worktree && core.bare !== true) {
      const expandedWorkTree = expandHomePath(core.worktree, resolved, { platform, homeDir });
      const resolvedWorkTree = realpathOrResolved(expandedWorkTree, { platform });
      let workTreeExists = false;
      try {
        workTreeExists = fs.statSync(resolvedWorkTree).isDirectory();
      } catch {
        workTreeExists = false;
      }
      if (workTreeExists) {
        return {
          kind: "git-worktree",
          isGit: true,
          isBareGit: false,
          isDetachedWorktree: true,
          gitDir: resolved,
          workTree: resolvedWorkTree,
        };
      }
    }
    return {
      kind: "git-bare",
      isGit: false,
      isBareGit: true,
      isDetachedWorktree: false,
      gitDir: resolved,
      workTree: null,
    };
  }

  return {
    kind: "none",
    isGit: false,
    isBareGit: false,
    isDetachedWorktree: false,
    gitDir: null,
    workTree: null,
  };
}

function parseIsoTimestampMs(value) {
  if (typeof value !== "string" || !value.trim()) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

function readRepoPacksConfig(configPath) {
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function createRepoRegistry({
  configPath,
  defaultCwd,
  allowedRoots,
  allowNonSystemDrives = false,
  platform = process.platform,
  env = process.env,
  scanRoots = PACK_DEFAULT_SCAN_ROOTS,
  presets = DEFAULT_PACK_PRESETS,
  log = () => {},
} = {}) {
  const registeredPresets = presets.map((p) => ({
    group: p.group || "other",
    name: p.name,
    path: p.path,
  }));

  function registerPreset(preset) {
    if (!preset || typeof preset.path !== "string" || !preset.path.trim()) {
      throw new TypeError("registerPreset requires { path, name?, group? }");
    }
    const expanded = expandHomePath(preset.path, defaultCwd);
    const resolvedKey = pathKey(realpathOrResolved(expanded));
    const exists = registeredPresets.some(
      (p) => pathKey(realpathOrResolved(expandHomePath(p.path, defaultCwd))) === resolvedKey,
    );
    if (!exists) {
      registeredPresets.push({
        group: preset.group || "other",
        name: preset.name || path.basename(expanded) || deriveArchiveStem(expanded),
        path: preset.path,
      });
    }
  }

  function loadCustomRepoPaths(overrideConfigPath = configPath) {
    try {
      const raw = fs.readFileSync(overrideConfigPath, "utf8");
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed?.custom_paths)) return [];
      const seen = new Set();
      const out = [];
      for (const item of parsed.custom_paths) {
        const rawPath = typeof item === "string" ? item : item?.path;
        if (typeof rawPath !== "string" || !rawPath.trim()) continue;
        const expanded = expandHomePath(rawPath, defaultCwd);
        const resolved = realpathOrResolved(expanded);
        const key = pathKey(resolved);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          path: shortenHomePath(expanded),
          resolved,
          added_at: typeof item?.added_at === "string" ? item.added_at : null,
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  function saveCustomRepoPaths(items, overrideConfigPath = configPath) {
    const existing = readRepoPacksConfig(overrideConfigPath);
    const payload = {
      ...existing,
      custom_paths: items.map((item) => ({
        path: item.path,
        added_at: item.added_at ?? new Date().toISOString(),
      })),
    };
    writeJsonAtomic(overrideConfigPath, payload);
  }

  function normalizeRecentPacks(rawList) {
    if (!Array.isArray(rawList)) return [];
    const sorted = rawList
      .map((item, idx) => ({ item, idx, ts: parseIsoTimestampMs(item?.packed_at) }))
      .sort((a, b) => (b.ts !== a.ts ? b.ts - a.ts : a.idx - b.idx));
    const seen = new Set();
    const out = [];
    for (const { item } of sorted) {
      const rawPath = typeof item?.path === "string" ? item.path.trim() : "";
      if (!rawPath) continue;
      const expanded = expandHomePath(rawPath, defaultCwd);
      const resolved = realpathOrResolved(expanded);
      const key = pathKey(resolved);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        stem:
          typeof item?.stem === "string" && item.stem.trim()
            ? item.stem.trim()
            : deriveArchiveStem(expanded),
        path: shortenHomePath(expanded),
        resolved,
        packed_at: typeof item?.packed_at === "string" ? item.packed_at : null,
      });
    }
    return out;
  }

  function loadRecentPacks(overrideConfigPath = configPath) {
    const parsed = readRepoPacksConfig(overrideConfigPath);
    return normalizeRecentPacks(parsed?.recent_packs);
  }

  function recordRecentPack(entry, overrideConfigPath = configPath) {
    try {
      const existing = readRepoPacksConfig(overrideConfigPath);
      const entryKey = pathKey(entry.resolved);
      const prev = normalizeRecentPacks(existing.recent_packs).filter(
        (item) => pathKey(item.resolved) !== entryKey,
      );
      const next = [
        {
          stem: entry.stem,
          path: entry.path,
          packed_at: new Date().toISOString(),
        },
        ...prev.map((item) => ({
          stem: item.stem,
          path: item.path,
          packed_at: item.packed_at,
        })),
      ].slice(0, RECENT_PACKS_MAX);
      const payload = {
        ...existing,
        custom_paths: Array.isArray(existing.custom_paths) ? existing.custom_paths : [],
        recent_packs: next,
      };
      writeJsonAtomic(overrideConfigPath, payload);
    } catch (err) {
      log("recent_pack_save_failed", { error: errorCode(err) });
    }
  }

  function inspectRepoCandidate(rawPath, meta = {}) {
    const expanded = expandHomePath(rawPath, defaultCwd);
    const resolved = realpathOrResolved(expanded);
    let exists = false;
    let isGit = false;
    let isBareGit = false;
    let isDetachedWorktree = false;
    let workTreeResolved = null;
    try {
      const st = fs.statSync(resolved);
      exists = st.isDirectory();
      if (exists) {
        const gitCtx = resolveGitRepoContext(resolved, { platform });
        isGit = gitCtx.isGit;
        isBareGit = gitCtx.isBareGit;
        isDetachedWorktree = gitCtx.isDetachedWorktree;
        if (gitCtx.isDetachedWorktree && gitCtx.workTree) {
          workTreeResolved = gitCtx.workTree;
        }
      }
    } catch {
      exists = false;
    }
    const stem = deriveArchiveStem(expanded);
    return {
      name: meta.name || path.basename(expanded) || stem,
      archive_name: `${stem}.zip`,
      path: shortenHomePath(expanded),
      resolved,
      group: meta.group || "other",
      preset: meta.preset === true,
      custom: meta.custom === true,
      exists,
      is_git: isGit,
      is_bare_git: isBareGit,
      is_detached_worktree: isDetachedWorktree,
      ...(workTreeResolved
        ? {
            work_tree: shortenHomePath(workTreeResolved, { platform }),
            work_tree_resolved: workTreeResolved,
          }
        : {}),
    };
  }

  function resolvePackPath(rawPath, overrides = {}) {
    if (typeof rawPath !== "string" || !rawPath.trim()) {
      return { ok: false, status: 400, error: "empty_path" };
    }
    return resolveDirInsideRoots(rawPath, {
      defaultCwd: overrides.defaultCwd ?? defaultCwd,
      allowedRoots: overrides.allowedRoots ?? allowedRoots,
      platform: overrides.platform ?? platform,
      allowNonSystemDrives: overrides.allowNonSystemDrives ?? allowNonSystemDrives,
      env: overrides.env ?? env,
    });
  }

  function addCustomRepoPath(rawPath) {
    const check = resolvePackPath(rawPath);
    if (!check.ok) {
      return {
        ok: false,
        status: check.status,
        error: check.error,
        path: check.cwd ?? rawPath ?? "",
        ...(check.allowed_roots ? { allowed_roots: check.allowed_roots } : {}),
      };
    }
    const existing = loadCustomRepoPaths();
    const targetKey = pathKey(check.cwd);
    if (!existing.some((item) => pathKey(item.resolved) === targetKey)) {
      existing.push({
        path: shortenHomePath(check.cwd),
        resolved: check.cwd,
        added_at: new Date().toISOString(),
      });
      saveCustomRepoPaths(existing);
    }
    const item = inspectRepoCandidate(check.cwd, { group: "custom", custom: true });
    return { ok: true, item, custom_paths: existing.map((c) => c.path) };
  }

  function removeCustomRepoPath(rawPath) {
    const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
    if (!trimmed) {
      return { ok: false, status: 400, error: "empty_path" };
    }
    const targetKey = pathKey(realpathOrResolved(expandHomePath(trimmed, defaultCwd)));
    const existing = loadCustomRepoPaths();
    const next = existing.filter(
      (item) => pathKey(item.resolved) !== targetKey && item.path !== trimmed,
    );
    saveCustomRepoPaths(next);
    return { ok: true, custom_paths: next.map((c) => c.path) };
  }

  function listAvailableRepos({
    scanRoots: overrideScanRoots = scanRoots,
    presets: overridePresets = registeredPresets,
    configPath: overrideConfigPath = configPath,
  } = {}) {
    const byResolved = new Map();
    const groupOrder = ["repo", "drive", "other", "custom"];
    const groupLabels = {
      repo: "~/repo",
      drive: "~/kworkspace/src/wps.cn/drive",
      other: "其他位置",
      custom: "自定义位置",
    };

    // 1. 先放入预设项目（保持预设顺序，跳过本地不存在的预设项）
    for (const preset of overridePresets) {
      const info = inspectRepoCandidate(preset.path, {
        name: preset.name,
        group: preset.group,
        preset: true,
      });
      if (!info.exists) continue;
      const key = pathKey(info.resolved);
      if (!byResolved.has(key)) {
        byResolved.set(key, info);
      }
    }

    // 2. 扫描默认根目录下一级子目录
    const expandedRoots = overrideScanRoots.map((root) => {
      const normalized = String(root ?? "").replace(/\\/g, "/");
      const base = path.posix.basename(normalized).toLowerCase();
      return {
        raw: root,
        expanded: expandHomePath(root, defaultCwd),
        group: normalized.includes("wps.cn/drive")
          ? "drive"
          : base === "repo" || base === "repos"
            ? "repo"
            : "other",
      };
    });
    for (const rootInfo of expandedRoots) {
      let entries;
      try {
        entries = fs.readdirSync(rootInfo.expanded, { withFileTypes: true });
      } catch {
        continue;
      }
      const dirNames = entries
        .filter((ent) => !ent.name.startsWith(".") && (ent.isDirectory() || ent.isSymbolicLink()))
        .map((ent) => ent.name)
        .sort((a, b) => a.localeCompare(b));
      for (const dirName of dirNames) {
        const full = path.join(rootInfo.expanded, dirName);
        let isDir = false;
        try {
          isDir = fs.statSync(full).isDirectory();
        } catch {
          isDir = false;
        }
        if (!isDir) continue;
        const info = inspectRepoCandidate(full, {
          name: dirName,
          group: rootInfo.group,
          preset: false,
        });
        const key = pathKey(info.resolved);
        if (!byResolved.has(key)) {
          byResolved.set(key, info);
        }
      }
    }

    // 3. 合并本地保存的自定义路径（即使暂时不存在也保留，方便用户查看与删除）
    const customSaved = loadCustomRepoPaths(overrideConfigPath);
    for (const item of customSaved) {
      const key = pathKey(item.resolved);
      const existing = byResolved.get(key);
      if (existing) {
        existing.custom = true;
      } else {
        byResolved.set(
          key,
          inspectRepoCandidate(item.path, {
            group: "custom",
            preset: false,
            custom: true,
          }),
        );
      }
    }

    const allItems = [...byResolved.values()];
    const recentPacks = loadRecentPacks(overrideConfigPath);
    const recentItems = [];
    for (const entry of recentPacks) {
      if (recentItems.length >= RECENT_REPOS_DISPLAY_MAX) break;
      const base =
        byResolved.get(pathKey(entry.resolved)) ??
        inspectRepoCandidate(entry.path, {
          group: "recent",
          preset: false,
          custom: false,
        });
      if (!base.exists) continue;
      recentItems.push({
        ...base,
        group: "recent",
        recent: true,
        packed_at: entry.packed_at,
      });
    }

    const groups = groupOrder
      .map((id) => ({
        id,
        label: groupLabels[id] ?? id,
        items: allItems.filter((item) => item.group === id),
      }))
      .filter((g) => g.items.length > 0);

    if (recentItems.length > 0) {
      groups.unshift({
        id: "recent",
        label: "最近使用",
        items: recentItems,
      });
    }

    return {
      scan_roots: overrideScanRoots.map((r) => shortenHomePath(expandHomePath(r, defaultCwd))),
      groups,
      items: allItems,
      recent_items: recentItems,
      custom_paths: customSaved.map((c) => c.path),
    };
  }

  return {
    registerPreset,
    getPresets: () => registeredPresets.map((p) => ({ ...p })),
    inspectRepoCandidate,
    listAvailableRepos,
    loadCustomRepoPaths,
    saveCustomRepoPaths,
    addCustomRepoPath,
    removeCustomRepoPath,
    loadRecentPacks,
    recordRecentPack,
    resolvePackPath,
    deriveArchiveStem,
    getConfig: () => ({
      configPath,
      defaultCwd,
      allowedRoots: [...allowedRoots],
      allowNonSystemDrives,
      platform,
      scanRoots: [...scanRoots],
    }),
  };
}
