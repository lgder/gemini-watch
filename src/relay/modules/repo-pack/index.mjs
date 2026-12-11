import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { clampInt, errorCode, shortenHomePath } from "../../core/config.mjs";
import { runGitBuffer } from "../../core/process.mjs";
import { deriveArchiveStem, resolveGitRepoContext } from "../../core/repo-registry.mjs";

export const PACK_DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const PACK_DEFAULT_MAX_ARCHIVE_BYTES = 45 * 1024 * 1024;
export const PACK_MAX_FILES = 20000;
export const PACK_GIT_TIMEOUT_MS = 30000;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 纯 Node.js 标准 ZIP 构建器（无外部 zip 二进制依赖）：
 * - 对每个文件尝试 DEFLATE level 9，仅在压缩后更小时采用 DEFLATE，否则 STORE；
 * - 置 UTF-8 标志位（0x0800），保留 Unix 权限位，不写多余扩展头以最小化体积。
 */
export function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const cleanName = String(entry.name || "")
      .replace(/\\/g, "/")
      .replace(/^\/+/, "");
    if (!cleanName) continue;
    const nameBuf = Buffer.from(cleanName, "utf8");
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? "");
    const crc = crc32(raw);

    let method = 0;
    let payload = raw;
    if (raw.length > 0) {
      const deflated = zlib.deflateRawSync(raw, { level: 9 });
      if (deflated.length < raw.length) {
        method = 8;
        payload = deflated;
      }
    }

    const mode = Number.isInteger(entry.mode) ? entry.mode : 0o100644;
    const externalAttrs = ((mode & 0xffff) << 16) >>> 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x0021, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x0021, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(externalAttrs, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(centralParts.length / 2, 8);
  eocd.writeUInt16LE(centralParts.length / 2, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

const DEFAULT_IGNORED_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".nox",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".parcel-cache",
  ".cache",
  ".gradle",
  ".idea",
  ".vscode",
  "coverage",
  ".nyc_output",
]);
const DEFAULT_IGNORED_FILE_RE = /^(?:\.DS_Store|Thumbs\.db|.*\.(?:pyc|pyo|swp|swo)|.*~)$/i;

function compileSimpleGitignore(repoDir) {
  const ignoreFile = path.join(repoDir, ".gitignore");
  let content;
  try {
    content = fs.readFileSync(ignoreFile, "utf8");
  } catch {
    return [];
  }
  const rules = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;
    const dirOnly = line.endsWith("/");
    const pattern = line.replace(/^\/+/, "").replace(/\/+$/, "");
    if (!pattern) continue;
    const anchored = line.startsWith("/") || pattern.includes("/");
    const escaped = pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*\*/g, "__DOUBLE_STAR__")
      .replace(/\*/g, "[^/]*")
      .replace(/\?/g, "[^/]")
      .replace(/__DOUBLE_STAR__/g, ".*");
    const re = anchored
      ? new RegExp(`^${escaped}(?:/.*)?$`)
      : new RegExp(`(?:^|/)${escaped}(?:/.*)?$`);
    rules.push({ re, dirOnly });
  }
  return rules;
}

function isIgnoredByRules(relPosix, isDir, rules) {
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) {
      if (rule.re.test(relPosix)) return true;
      continue;
    }
    if (rule.re.test(relPosix)) return true;
  }
  return false;
}

function parseGitCatFileBatch(buf, expectedCount) {
  const blobs = [];
  let offset = 0;
  for (let i = 0; i < expectedCount; i += 1) {
    const nl = buf.indexOf(0x0a, offset);
    if (nl < 0) break;
    const header = buf.subarray(offset, nl).toString("utf8");
    offset = nl + 1;
    if (header.endsWith(" missing")) {
      blobs.push(null);
      continue;
    }
    const parts = header.split(" ");
    const size = Number(parts[2]);
    if (!Number.isFinite(size) || size < 0 || offset + size > buf.length) break;
    blobs.push(buf.subarray(offset, offset + size));
    offset += size + 1;
  }
  return blobs;
}

export async function packRepoArchive(
  repoDir,
  {
    maxFileBytes = PACK_DEFAULT_MAX_FILE_BYTES,
    maxArchiveBytes = PACK_DEFAULT_MAX_ARCHIVE_BYTES,
    maxFiles = PACK_MAX_FILES,
    gitTimeoutMs = PACK_GIT_TIMEOUT_MS,
  } = {},
) {
  const stem = deriveArchiveStem(repoDir);
  const archiveName = `${stem}.zip`;
  const entries = [];
  let rawBytes = 0;
  let skippedLarge = 0;
  let mode = "dir";

  const collectWorkTreeFiles = (baseDir, relPaths) => {
    const seen = new Set();
    for (const rawRel of relPaths) {
      const relPosix = rawRel.replace(/\\/g, "/").replace(/^\/+/, "");
      if (!relPosix || seen.has(relPosix)) continue;
      if (relPosix === ".git" || relPosix.startsWith(".git/") || relPosix.includes("/.git/")) {
        continue;
      }
      if (relPosix === ".." || relPosix.startsWith("../") || relPosix.includes("/../")) continue;
      if (DEFAULT_IGNORED_FILE_RE.test(path.posix.basename(relPosix))) continue;
      seen.add(relPosix);

      const absFile = path.join(baseDir, relPosix);
      let st;
      try {
        st = fs.lstatSync(absFile);
      } catch {
        continue;
      }
      if (!st.isFile() || st.isSymbolicLink()) continue;
      if (st.size > maxFileBytes) {
        skippedLarge += 1;
        continue;
      }
      if (entries.length >= maxFiles) break;
      let data;
      try {
        data = fs.readFileSync(absFile);
      } catch {
        continue;
      }
      rawBytes += data.length;
      entries.push({
        name: `${stem}/${relPosix}`,
        data,
        mode: st.mode & 0o111 ? 0o100755 : 0o100644,
      });
    }
  };

  // 1. 检测分离工作区 Git 仓库（例如 yadm: ~/.local/share/yadm/repo.git + core.worktree = ~）
  //    仅打包已跟踪文件（--cached），避免将整个 worktree（如 $HOME）中的未跟踪文件打入压缩包
  const gitCtx = resolveGitRepoContext(repoDir);
  if (gitCtx.kind === "git-worktree" && gitCtx.gitDir && gitCtx.workTree) {
    mode = "git-worktree";
    const lsRes = await runGitBuffer(
      ["--git-dir", gitCtx.gitDir, "--work-tree", gitCtx.workTree, "ls-files", "-z", "--cached"],
      { cwd: gitCtx.workTree, timeoutMs: gitTimeoutMs, maxBytes: maxArchiveBytes * 2 },
    );
    if (!lsRes.ok) {
      return {
        ok: false,
        status: 500,
        error: "git_ls_files_failed",
        detail: lsRes.stderr || lsRes.error,
      };
    }
    const relPaths = lsRes.stdout.toString("utf8").split("\0").filter(Boolean);
    collectWorkTreeFiles(gitCtx.workTree, relPaths);
  } else {
  // 2. 检测 bare git 仓库（无 core.worktree，从 HEAD 读取）
  const bareCheck = await runGitBuffer(
    ["--git-dir", repoDir, "rev-parse", "--is-bare-repository"],
    { cwd: repoDir, timeoutMs: gitTimeoutMs, maxBytes: maxArchiveBytes * 2 },
  );
  if (bareCheck.ok && bareCheck.stdout.toString("utf8").trim() === "true") {
    mode = "git-bare";
    const treeRes = await runGitBuffer(
      ["--git-dir", repoDir, "ls-tree", "-r", "-z", "--long", "HEAD"],
      { cwd: repoDir, timeoutMs: gitTimeoutMs, maxBytes: maxArchiveBytes * 2 },
    );
    if (!treeRes.ok) {
      return {
        ok: false,
        status: 400,
        error: "git_bare_empty_or_invalid",
        detail: treeRes.stderr || treeRes.error,
      };
    }
    const records = treeRes.stdout.toString("utf8").split("\0").filter(Boolean);
    const selected = [];
    for (const rec of records) {
      const tabIdx = rec.indexOf("\t");
      if (tabIdx < 0) continue;
      const metaParts = rec.slice(0, tabIdx).trim().split(/\s+/);
      const relPath = rec.slice(tabIdx + 1);
      if (metaParts.length < 4 || !relPath) continue;
      const [fileMode, objType, oid, sizeStr] = metaParts;
      if (objType !== "blob" || fileMode === "120000") continue;
      const size = Number(sizeStr);
      if (Number.isFinite(size) && size > maxFileBytes) {
        skippedLarge += 1;
        continue;
      }
      if (selected.length >= maxFiles) break;
      selected.push({
        oid,
        relPath: relPath.replace(/\\/g, "/").replace(/^\/+/, ""),
        mode: fileMode === "100755" ? 0o100755 : 0o100644,
      });
    }
    if (selected.length > 0) {
      const batchInput = `${selected.map((s) => s.oid).join("\n")}\n`;
      const batchRes = await runGitBuffer(["--git-dir", repoDir, "cat-file", "--batch"], {
        cwd: repoDir,
        input: batchInput,
        timeoutMs: gitTimeoutMs,
        maxBytes: maxArchiveBytes * 4,
      });
      if (!batchRes.ok) {
        return {
          ok: false,
          status: batchRes.error === "archive_too_large" ? 413 : 500,
          error: batchRes.error || "git_cat_file_failed",
          detail: batchRes.stderr,
        };
      }
      const blobs = parseGitCatFileBatch(batchRes.stdout, selected.length);
      for (let i = 0; i < selected.length; i += 1) {
        const data = blobs[i];
        if (!data) continue;
        if (data.length > maxFileBytes) {
          skippedLarge += 1;
          continue;
        }
        rawBytes += data.length;
        entries.push({
          name: `${stem}/${selected[i].relPath}`,
          data,
          mode: selected[i].mode,
        });
      }
    }
  } else {
    // 2. 检测常规 git 工作区（排除 .git 历史与 .gitignore 忽略文件）
    const wtCheck = await runGitBuffer(["-C", repoDir, "rev-parse", "--is-inside-work-tree"], {
      cwd: repoDir,
      timeoutMs: gitTimeoutMs,
      maxBytes: maxArchiveBytes * 2,
    });
    if (wtCheck.ok && wtCheck.stdout.toString("utf8").trim() === "true") {
      mode = "git";
      const lsRes = await runGitBuffer(
        ["-C", repoDir, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        { cwd: repoDir, timeoutMs: gitTimeoutMs, maxBytes: maxArchiveBytes * 2 },
      );
      if (!lsRes.ok) {
        return {
          ok: false,
          status: 500,
          error: "git_ls_files_failed",
          detail: lsRes.stderr || lsRes.error,
        };
      }
      const relPaths = lsRes.stdout.toString("utf8").split("\0").filter(Boolean);
      collectWorkTreeFiles(repoDir, relPaths);
    } else {
      // 3. 普通目录：尊重根目录 .gitignore + 默认常见忽略规则
      mode = "dir";
      const rules = compileSimpleGitignore(repoDir);
      const walk = (currentDir, relPrefix) => {
        if (entries.length >= maxFiles) return;
        let dirEntries;
        try {
          dirEntries = fs.readdirSync(currentDir, { withFileTypes: true });
        } catch {
          return;
        }
        dirEntries.sort((a, b) => a.name.localeCompare(b.name));
        for (const ent of dirEntries) {
          if (entries.length >= maxFiles) break;
          if (ent.isSymbolicLink()) continue;
          const relPosix = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
          if (ent.isDirectory()) {
            if (DEFAULT_IGNORED_DIRS.has(ent.name)) continue;
            if (isIgnoredByRules(relPosix, true, rules)) continue;
            walk(path.join(currentDir, ent.name), relPosix);
            continue;
          }
          if (!ent.isFile()) continue;
          if (DEFAULT_IGNORED_FILE_RE.test(ent.name)) continue;
          if (isIgnoredByRules(relPosix, false, rules)) continue;
          const absFile = path.join(currentDir, ent.name);
          let st;
          try {
            st = fs.lstatSync(absFile);
          } catch {
            continue;
          }
          if (!st.isFile()) continue;
          if (st.size > maxFileBytes) {
            skippedLarge += 1;
            continue;
          }
          let data;
          try {
            data = fs.readFileSync(absFile);
          } catch {
            continue;
          }
          rawBytes += data.length;
          entries.push({
            name: `${stem}/${relPosix}`,
            data,
            mode: st.mode & 0o111 ? 0o100755 : 0o100644,
          });
        }
      };
      walk(repoDir, "");
    }
  }
  }

  if (entries.length === 0) {
    return { ok: false, status: 400, error: "empty_repo", skipped_large: skippedLarge, mode };
  }

  const zipBuffer = buildZipBuffer(entries);
  if (zipBuffer.length > maxArchiveBytes) {
    return {
      ok: false,
      status: 413,
      error: "archive_too_large",
      zip_bytes: zipBuffer.length,
      limit_bytes: maxArchiveBytes,
      files: entries.length,
    };
  }

  return {
    ok: true,
    filename: archiveName,
    stem,
    mode,
    files: entries.length,
    raw_bytes: rawBytes,
    zip_bytes: zipBuffer.length,
    skipped_large: skippedLarge,
    buffer: zipBuffer,
  };
}

export default {
  name: "repo-pack",
  order: 30,
  register(ctx) {
    const env = ctx.config.env;
    const maxFileBytes = clampInt(
      env.PACK_MAX_FILE_BYTES,
      64 * 1024,
      50 * 1024 * 1024,
      PACK_DEFAULT_MAX_FILE_BYTES,
    );
    const maxArchiveBytes = clampInt(
      env.PACK_MAX_ARCHIVE_BYTES,
      256 * 1024,
      200 * 1024 * 1024,
      PACK_DEFAULT_MAX_ARCHIVE_BYTES,
    );

    ctx.registerHealth("repo_pack", () => {
      const repoCfg = ctx.repos.getConfig();
      return {
        endpoints: ["/api/repos", "/api/repos/custom", "/api/repos/pack"],
        scan_roots: repoCfg.scanRoots,
        allowed_roots: repoCfg.allowedRoots,
        max_file_bytes: maxFileBytes,
        max_archive_bytes: maxArchiveBytes,
        config_path: repoCfg.configPath,
      };
    });

    ctx.addRoute(
      "GET",
      "/api/repos",
      (req, res) => {
        const listing = ctx.repos.listAvailableRepos();
        ctx.http.sendJSON(res, 200, { ok: true, ...listing });
      },
      { auth: true },
    );

    ctx.addRoute(
      "POST",
      "/api/repos/custom",
      async (req, res) => {
        const parsed = await ctx.http.readJsonBody(req, ctx.config.maxBodyBytes);
        if (!parsed.ok) {
          ctx.http.sendJSON(res, parsed.status, { ok: false, error: parsed.error });
          return;
        }
        const added = ctx.repos.addCustomRepoPath(parsed.body?.path);
        if (!added.ok) {
          ctx.http.sendJSON(res, added.status ?? 400, {
            ok: false,
            error: added.error,
            path: added.path ?? parsed.body?.path ?? "",
            ...(added.allowed_roots ? { allowed_roots: added.allowed_roots } : {}),
          });
          return;
        }
        ctx.log("repo_custom_added", { path: added.item.path });
        ctx.http.sendJSON(res, 200, added);
      },
      { auth: true },
    );

    const handleCustomRemove = async (req, res, { url } = {}) => {
      const queryPath = url?.searchParams?.get("path")?.trim() || "";
      let targetPath = queryPath;
      if (!targetPath) {
        const parsed = await ctx.http.readJsonBody(req, ctx.config.maxBodyBytes);
        if (!parsed.ok) {
          ctx.http.sendJSON(res, parsed.status, { ok: false, error: parsed.error });
          return;
        }
        targetPath = parsed.body?.path;
      }
      const removed = ctx.repos.removeCustomRepoPath(targetPath);
      if (!removed.ok) {
        ctx.http.sendJSON(res, removed.status ?? 400, { ok: false, error: removed.error });
        return;
      }
      ctx.log("repo_custom_removed", { path: targetPath });
      ctx.http.sendJSON(res, 200, removed);
    };

    ctx.addRoute("DELETE", "/api/repos/custom", handleCustomRemove, { auth: true });
    ctx.addRoute("POST", "/api/repos/custom/remove", handleCustomRemove, { auth: true });

    ctx.addRoute(
      "POST",
      "/api/repos/pack",
      async (req, res) => {
        const parsed = await ctx.http.readJsonBody(req, ctx.config.maxBodyBytes);
        if (!parsed.ok) {
          ctx.http.sendJSON(res, parsed.status, { ok: false, error: parsed.error });
          return;
        }
        const body = parsed.body;
        const check = ctx.repos.resolvePackPath(body?.path);
        if (!check.ok) {
          ctx.log("repo_pack_rejected", { error: check.error, path: check.cwd ?? body?.path ?? "" });
          ctx.http.sendJSON(res, check.status, {
            ok: false,
            error: check.error,
            path: check.cwd ?? body?.path ?? "",
            ...(check.allowed_roots ? { allowed_roots: check.allowed_roots } : {}),
          });
          return;
        }

        const gitCtx = resolveGitRepoContext(check.cwd, {
          platform: ctx.config.platform ?? process.platform,
        });
        if (gitCtx.isDetachedWorktree && gitCtx.workTree) {
          const wtAllowed = ctx.repos.resolvePackPath(gitCtx.workTree);
          if (!wtAllowed.ok) {
            ctx.log("repo_pack_rejected", {
              error: wtAllowed.error,
              path: wtAllowed.cwd ?? gitCtx.workTree,
            });
            ctx.http.sendJSON(res, wtAllowed.status, {
              ok: false,
              error: wtAllowed.error,
              path: wtAllowed.cwd ?? gitCtx.workTree,
              ...(wtAllowed.allowed_roots ? { allowed_roots: wtAllowed.allowed_roots } : {}),
            });
            return;
          }
        }

        if (body?.remember === true) {
          try {
            ctx.repos.addCustomRepoPath(check.cwd);
          } catch (err) {
            ctx.log("repo_custom_save_failed", { error: errorCode(err) });
          }
        }

        const startedMs = Date.now();
        const packed = await packRepoArchive(check.cwd, {
          maxFileBytes,
          maxArchiveBytes,
        });
        if (!packed.ok) {
          ctx.log("repo_pack_failed", {
            path: check.cwd,
            error: packed.error,
            detail: packed.detail ?? null,
          });
          ctx.http.sendJSON(res, packed.status ?? 500, packed);
          return;
        }

        ctx.repos.recordRecentPack({
          stem: packed.stem,
          path: shortenHomePath(check.cwd),
          resolved: check.cwd,
        });

        const durationMs = Date.now() - startedMs;
        const metaHeader = {
          filename: packed.filename,
          stem: packed.stem,
          mode: packed.mode,
          files: packed.files,
          raw_bytes: packed.raw_bytes,
          zip_bytes: packed.zip_bytes,
          skipped_large: packed.skipped_large,
          duration_ms: durationMs,
        };

        ctx.log("repo_packed", {
          path: shortenHomePath(check.cwd),
          ...metaHeader,
        });

        res.writeHead(200, {
          "Content-Type": "application/zip",
          "Content-Length": String(packed.buffer.length),
          "Content-Disposition": `attachment; filename="${packed.filename}"`,
          "Cache-Control": "no-store",
          "X-Repo-Pack-Meta": JSON.stringify(metaHeader),
          "X-Pack-Filename": packed.filename,
          "X-Pack-Stem": packed.stem,
          "X-Pack-Mode": packed.mode,
          "X-Pack-Files": String(packed.files),
          "X-Pack-Raw-Bytes": String(packed.raw_bytes),
          "X-Pack-Zip-Bytes": String(packed.zip_bytes),
          "X-Pack-Skipped-Large": String(packed.skipped_large),
          "X-Pack-Duration-Ms": String(durationMs),
        });
        res.end(packed.buffer);
      },
      { auth: true },
    );
  },
};
