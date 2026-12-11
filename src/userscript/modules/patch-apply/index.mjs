const PATCH_AUTO_CLEAN_KEY = "gemini_watch_patch_auto_clean";
const MAKE_ALL_TIMEOUT_MS = 90000;

export default {
  name: "patch-apply",
  order: 40,
  descriptionFragment: "Git Patch 自动识别匹配与冲突拦截应用",

  register(ctx) {
    const {
      dom,
      relay,
      showToast,
      renderHud,
      reportDiag,
      openPanel,
      closePanel,
      isPanelOpen,
      registerPanel,
      registerDockItem,
      onStorage,
      onBackendChange,
    } = ctx;
    const { domEl, formatBytesCompact, formatRelativeTime, svgEl } = dom;

    const PANEL_ID = "patch-apply";

    let patchAutoClean = false;
    try {
      patchAutoClean = localStorage.getItem(PATCH_AUTO_CLEAN_KEY) === "1";
    } catch {
      patchAutoClean = false;
    }

    const patchState = {
      get open() {
        return isPanelOpen(PANEL_ID);
      },
      set open(val) {
        if (val) openPanel(PANEL_ID);
        else closePanel(PANEL_ID);
      },
      loading: false,
      applying: false,
      deleting: false,
      making: false,
      makingKey: null,
      openingTerminalKey: null,
      loaded: false,
      dragOver: false,
      confirmClearAll: false,
      confirmClearTimer: null,
      autoCleanAfterApply: patchAutoClean,
      expandedFiles: new Set(),
      scanDirs: [],
      repos: [],
      items: [],
      statusText: "",
      errorText: "",
    };

    function createTerminalIcon() {
      return svgEl(
        "svg",
        {
          class: "gw-patch-term-icon",
          width: "14",
          height: "14",
          viewBox: "0 0 16 16",
          fill: "none",
          stroke: "currentColor",
          "stroke-width": "1.6",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
          "aria-hidden": "true",
        },
        svgEl("rect", { x: "1.5", y: "2.5", width: "13", height: "11", rx: "2" }),
        svgEl("polyline", { points: "4.5 6 7.5 8 4.5 10" }),
        svgEl("line", { x1: "8.5", y1: "10", x2: "11.5", y2: "10" }),
      );
    }

    function matchReasonLabel(reason) {
      switch (reason) {
        case "header":
          return "头部注释匹配";
        case "filename_exact":
          return "文件名精确匹配";
        case "filename_prefix":
          return "文件名前缀匹配";
        case "diff_prefix":
          return "Diff 路径前缀匹配";
        case "file_overlap":
          return "文件路径重合匹配";
        case "manual":
          return "手动指定";
        default:
          return "";
      }
    }

    function isObsoletePatchItem(item) {
      if (!item) return false;
      if (item.applied) return true;
      const st = item.check?.status;
      return (
        st === "already_applied" ||
        st === "conflict" ||
        st === "invalid_patch" ||
        st === "unsafe_patch" ||
        st === "read_error"
      );
    }

    function setPatchAutoClean(enabled) {
      patchAutoClean = Boolean(enabled);
      patchState.autoCleanAfterApply = patchAutoClean;
      try {
        localStorage.setItem(PATCH_AUTO_CLEAN_KEY, patchAutoClean ? "1" : "0");
      } catch {
        /* ignore */
      }
      renderHud();
    }

    function clearConfirmClearAll() {
      if (patchState.confirmClearTimer) {
        clearTimeout(patchState.confirmClearTimer);
        patchState.confirmClearTimer = null;
      }
      patchState.confirmClearAll = false;
    }

    function makePatchItemKey(source, filename, filePath) {
      return `${source}:${filePath || filename}`;
    }

    function toPatchUiItem(res, { source, content = null } = {}) {
      const key = makePatchItemKey(source, res.filename, res.file_path);
      const canApply = Boolean(res.match_status === "matched" && res.check?.can_apply);
      return {
        key,
        source,
        filename: res.filename || "unknown.patch",
        file_path: res.file_path || null,
        content,
        size: res.size || 0,
        mtime_ms: res.mtime_ms || null,
        match_status: res.match_status || "unmatched",
        match_reason: res.match_reason || null,
        repo: res.repo || null,
        candidates: Array.isArray(res.candidates) ? res.candidates : [],
        strip_level: res.strip_level || 1,
        summary: res.summary || { files: [], additions: 0, deletions: 0, hunks: 0 },
        check: res.check || { ok: false, status: "unknown", can_apply: false, detail: "" },
        selected: canApply,
        applied: false,
        blocked: false,
        applyError: "",
        applyDetail: "",
        makeStatus: "",
        makeSummary: "",
        makeDetail: "",
      };
    }

    let listReqSeq = 0;
    let loadingPort = null;

    async function refreshDownloadPatches({ silent = false } = {}) {
      const reqPort = relay.getActivePort();
      if (patchState.loading && loadingPort === reqPort) return;
      const seq = ++listReqSeq;
      loadingPort = reqPort;
      patchState.loading = true;
      patchState.errorText = "";
      patchState.statusText = "";
      if (!silent) renderHud();
      try {
        const res = await relay.relayGet("/api/patches/downloads", 20000, reqPort);
        if (seq !== listReqSeq || reqPort !== relay.getActivePort()) return;
        if (!res.ok) {
          patchState.errorText = `扫描下载目录失败：${res.error || `HTTP ${res.status}`}`;
          return;
        }
        patchState.scanDirs = Array.isArray(res.scan_dirs) ? res.scan_dirs : [];
        patchState.repos = Array.isArray(res.repos) ? res.repos : [];
        const repoByPath = new Map(patchState.repos.filter((r) => r?.path).map((r) => [r.path, r]));
        const localItems = patchState.items
          .filter((item) => item.source === "local")
          .map((item) => {
            const freshRepo = item.repo?.path ? repoByPath.get(item.repo.path) : null;
            return freshRepo ? { ...item, repo: freshRepo } : item;
          });
        const downloadItems = (Array.isArray(res.patches) ? res.patches : []).map((p) =>
          toPatchUiItem(p, { source: "download", content: null }),
        );
        patchState.items = [...localItems, ...downloadItems];
        patchState.loaded = true;
      } catch (error) {
        if (seq !== listReqSeq || reqPort !== relay.getActivePort()) return;
        patchState.errorText = `无法连接本机 relay：${error?.message ?? "unknown"}`;
      } finally {
        if (seq === listReqSeq) {
          patchState.loading = false;
          loadingPort = null;
          renderHud();
        }
      }
    }

    function togglePatchPanel() {
      const willOpen = !isPanelOpen(PANEL_ID);
      clearConfirmClearAll();
      patchState.dragOver = false;
      patchState.errorText = "";
      patchState.statusText = "";
      if (willOpen) {
        openPanel(PANEL_ID);
        refreshDownloadPatches({ silent: patchState.loaded });
      } else {
        closePanel(PANEL_ID);
      }
    }

    async function cleanupPatchItems(targetKeys = null, { silent = false } = {}) {
      if (patchState.deleting || patchState.applying) return { ok: false, error: "busy" };
      clearConfirmClearAll();
      const keySet = Array.isArray(targetKeys) ? new Set(targetKeys) : null;
      const targets = keySet
        ? patchState.items.filter((i) => keySet.has(i.key))
        : [...patchState.items];
      if (targets.length === 0) {
        return { ok: true, deleted_count: 0, local_removed: 0, failed_count: 0 };
      }

      const localTargets = targets.filter((i) => i.source === "local" || !i.file_path);
      const downloadTargets = targets.filter((i) => i.source === "download" && Boolean(i.file_path));

      if (downloadTargets.length === 0) {
        const removedKeys = new Set(localTargets.map((i) => i.key));
        patchState.items = patchState.items.filter((i) => !removedKeys.has(i.key));
        for (const k of removedKeys) patchState.expandedFiles.delete(k);
        if (!silent) {
          patchState.errorText = "";
          patchState.statusText = `已从列表移除 ${localTargets.length} 个本地 Patch`;
          showToast(patchState.statusText, 2400);
        }
        renderHud();
        return { ok: true, deleted_count: 0, local_removed: localTargets.length, failed_count: 0 };
      }

      patchState.deleting = true;
      if (!silent) {
        patchState.errorText = "";
        patchState.statusText = `正在清理 ${targets.length} 个 Patch…`;
      }
      renderHud();

      const targetPort = relay.getActivePort();
      try {
        const res = await relay.relayPost(
          "/api/patches/delete",
          { file_paths: downloadTargets.map((i) => i.file_path) },
          20000,
          targetPort,
        );
        if (targetPort !== relay.getActivePort()) return { ok: true, stale: true };
        const resultList = Array.isArray(res.results) ? res.results : [];
        const removedKeys = new Set(localTargets.map((i) => i.key));
        let deletedDisk = 0;
        let missingDisk = 0;
        const failedNames = [];

        for (let i = 0; i < downloadTargets.length; i += 1) {
          const item = downloadTargets[i];
          const r = resultList[i];
          if (r && r.ok) {
            removedKeys.add(item.key);
            if (r.deleted) deletedDisk += 1;
            else if (r.already_missing) missingDisk += 1;
          } else {
            failedNames.push(item.filename);
          }
        }

        patchState.items = patchState.items.filter((i) => !removedKeys.has(i.key));
        for (const k of removedKeys) patchState.expandedFiles.delete(k);

        const totalCleaned = localTargets.length + deletedDisk + missingDisk;
        reportDiag("patch_cleanup", {
          deleted_disk: deletedDisk,
          missing_disk: missingDisk,
          local_removed: localTargets.length,
          failed_count: failedNames.length,
        });

        if (!silent) {
          if (failedNames.length > 0) {
            patchState.errorText = `清理失败（${failedNames.join("、")}）：${res.error || "delete_failed"}`;
            patchState.statusText = totalCleaned > 0 ? `其余 ${totalCleaned} 个已清理` : "";
          } else {
            patchState.errorText = "";
            const msg =
              deletedDisk > 0
                ? `已清理 ${totalCleaned} 个 Patch（删除下载文件 ${deletedDisk} 个）`
                : `已清理 ${totalCleaned} 个 Patch`;
            patchState.statusText = msg;
            showToast(msg, 2600);
          }
        }

        return {
          ok: failedNames.length === 0,
          deleted_count: deletedDisk,
          missing_count: missingDisk,
          local_removed: localTargets.length,
          failed_count: failedNames.length,
        };
      } catch (error) {
        if (!silent) {
          patchState.errorText = `清理 Patch 失败：${error?.message ?? "relay 无响应"}`;
          patchState.statusText = "";
        }
        return { ok: false, error: error?.message ?? "request_failed" };
      } finally {
        patchState.deleting = false;
        renderHud();
      }
    }

    async function readFileAsText(file) {
      if (typeof file?.text === "function") {
        return file.text();
      }
      if (typeof FileReader === "function") {
        return new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result ?? ""));
          reader.onerror = () => reject(new Error("read_failed"));
          reader.readAsText(file);
        });
      }
      return String(file?.content ?? "");
    }

    async function inspectLocalPatchFiles(fileList) {
      const files = [...(fileList || [])].filter(Boolean);
      if (files.length === 0) return { ok: false, error: "empty_files" };
      patchState.loading = true;
      patchState.errorText = "";
      patchState.statusText = `正在检测 ${files.length} 个 Patch 文件…`;
      renderHud();
      try {
        const payloadPatches = [];
        for (const file of files) {
          const content = await readFileAsText(file);
          payloadPatches.push({
            filename: file.name || "patch.patch",
            content,
          });
        }
        const reqPort = relay.getActivePort();
        const seq = ++listReqSeq;
        const res = await relay.relayPost(
          "/api/patches/inspect",
          { patches: payloadPatches },
          20000,
          reqPort,
        );
        if (seq !== listReqSeq || reqPort !== relay.getActivePort()) {
          return { ok: false, error: "backend_changed" };
        }
        if (!res.ok || !Array.isArray(res.results)) {
          patchState.errorText = `检测 Patch 失败：${res.error || `HTTP ${res.status}`}`;
          patchState.statusText = "";
          return { ok: false, error: res.error || "inspect_failed" };
        }
        if (Array.isArray(res.repos)) {
          patchState.repos = res.repos;
        }
        const newLocalItems = res.results.map((r, idx) =>
          toPatchUiItem(r, { source: "local", content: payloadPatches[idx]?.content ?? "" }),
        );
        const newKeys = new Set(newLocalItems.map((i) => i.key));
        patchState.items = [...newLocalItems, ...patchState.items.filter((i) => !newKeys.has(i.key))];
        patchState.loaded = true;
        patchState.statusText = "";

        const conflictCount = newLocalItems.filter((i) => i.check?.status === "conflict").length;
        if (conflictCount > 0) {
          patchState.errorText = `检测到 ${conflictCount} 个 Patch 存在冲突，已禁止自动应用，请查看下方冲突详情`;
          showToast(`检测到 ${conflictCount} 个 Patch 存在冲突，已阻止应用`, 3600);
        }
        return { ok: true, results: newLocalItems };
      } catch (error) {
        patchState.errorText = `检测 Patch 失败：${error?.message ?? "relay 无响应"}`;
        patchState.statusText = "";
        return { ok: false, error: error?.message ?? "request_failed" };
      } finally {
        patchState.loading = false;
        renderHud();
      }
    }

    async function overridePatchRepo(itemKey, repoPath) {
      const idx = patchState.items.findIndex((i) => i.key === itemKey);
      if (idx < 0 || !repoPath) return { ok: false, error: "not_found" };
      const item = patchState.items[idx];
      patchState.loading = true;
      patchState.errorText = "";
      renderHud();
      try {
        const reqPatch = {
          filename: item.filename,
          repo_path: repoPath,
          ...(item.content !== null ? { content: item.content } : { file_path: item.file_path }),
        };
        const reqPort = relay.getActivePort();
        const seq = ++listReqSeq;
        const res = await relay.relayPost(
          "/api/patches/inspect",
          { patches: [reqPatch] },
          20000,
          reqPort,
        );
        if (seq !== listReqSeq || reqPort !== relay.getActivePort()) {
          return { ok: false, error: "backend_changed" };
        }
        if (!res.ok || !Array.isArray(res.results) || !res.results[0]) {
          patchState.errorText = `切换目标仓库检测失败：${res.error || `HTTP ${res.status}`}`;
          return { ok: false, error: res.error || "inspect_failed" };
        }
        if (Array.isArray(res.repos)) {
          patchState.repos = res.repos;
        }
        const updated = toPatchUiItem(res.results[0], {
          source: item.source,
          content: item.content,
        });
        updated.key = item.key;
        patchState.items[idx] = updated;
        return { ok: true, item: updated };
      } catch (error) {
        patchState.errorText = `切换目标仓库失败：${error?.message ?? "relay 无响应"}`;
        return { ok: false, error: error?.message ?? "request_failed" };
      } finally {
        patchState.loading = false;
        renderHud();
      }
    }

    async function applyPatchItems(targetKeys = null) {
      if (patchState.applying) return { ok: false, error: "busy" };
      const targets = targetKeys
        ? patchState.items.filter((i) => targetKeys.includes(i.key) && !i.applied)
        : patchState.items.filter((i) => i.selected && !i.applied);

      if (targets.length === 0) {
        patchState.errorText = "没有可应用的 Patch（请先勾选校验通过的补丁）";
        renderHud();
        return { ok: false, error: "nothing_selected" };
      }

      const blockedLocally = targets.filter((i) => !i.check?.can_apply || !i.repo?.path);
      if (blockedLocally.length > 0) {
        patchState.errorText = `存在 ${blockedLocally.length} 个冲突或未匹配仓库的 Patch，已阻止应用：${blockedLocally.map((b) => b.filename).join("、")}`;
        showToast("存在冲突或未匹配的 Patch，已阻止应用", 3600);
        renderHud();
        return { ok: false, error: "patch_blocked", blocked_count: blockedLocally.length };
      }

      patchState.applying = true;
      patchState.errorText = "";
      patchState.statusText = `正在校验并应用 ${targets.length} 个 Patch…`;
      renderHud();

      const targetPort = relay.getActivePort();
      try {
        const reqPatches = targets.map((item) => ({
          filename: item.filename,
          repo_path: item.repo?.path,
          ...(item.content !== null ? { content: item.content } : { file_path: item.file_path }),
        }));
        const res = await relay.relayPost(
          "/api/patches/apply",
          { patches: reqPatches },
          30000,
          targetPort,
        );
        const results = Array.isArray(res.results) ? res.results : [];
        for (let i = 0; i < targets.length; i += 1) {
          const target = targets[i];
          const r = results[i];
          if (!r) continue;
          target.applied = r.applied === true;
          target.blocked = r.blocked === true;
          target.applyError = r.error || "";
          target.applyDetail = r.detail || "";
          if (r.repo) target.repo = r.repo;
          if (r.check) target.check = r.check;
          if (target.applied) target.selected = false;
        }

        const appliedCount = Number(res.applied_count ?? targets.filter((t) => t.applied).length);
        const blockedCount = Number(res.blocked_count ?? targets.filter((t) => t.blocked).length);

        reportDiag("patch_apply", {
          applied_count: appliedCount,
          blocked_count: blockedCount,
          files: targets.map((t) => ({
            filename: t.filename,
            repo: t.repo?.path ?? null,
            applied: t.applied,
            error: t.applyError || null,
          })),
        });

        let autoCleanedCount = 0;
        if (patchState.autoCleanAfterApply && appliedCount > 0) {
          const appliedDownloads = targets.filter(
            (t) => t.applied && t.source === "download" && Boolean(t.file_path),
          );
          if (appliedDownloads.length > 0) {
            try {
              const delRes = await relay.relayPost(
                "/api/patches/delete",
                { file_paths: appliedDownloads.map((t) => t.file_path) },
                15000,
                targetPort,
              );
              const delResults = Array.isArray(delRes.results) ? delRes.results : [];
              const cleanedKeys = new Set();
              for (let i = 0; i < appliedDownloads.length; i += 1) {
                if (delResults[i]?.ok) {
                  cleanedKeys.add(appliedDownloads[i].key);
                  if (delResults[i].deleted) autoCleanedCount += 1;
                }
              }
              if (cleanedKeys.size > 0) {
                patchState.items = patchState.items.filter((i) => !cleanedKeys.has(i.key));
                for (const k of cleanedKeys) patchState.expandedFiles.delete(k);
              }
            } catch {
              /* 自动清理失败不影响应用结果 */
            }
          }
        }

        patchState.statusText = "";
        if (blockedCount > 0) {
          const blockedNames = targets.filter((t) => t.blocked).map((t) => t.filename);
          patchState.errorText = `已阻止 ${blockedCount} 个存在冲突/校验失败的 Patch（${blockedNames.join("、")}）${appliedCount > 0 ? `；其余 ${appliedCount} 个已应用` : ""}`;
          showToast(`警告：${blockedCount} 个 Patch 存在冲突，已阻止应用`, 4200);
        } else if (appliedCount > 0) {
          const appliedDesc = targets
            .filter((t) => t.applied)
            .map((t) => `${t.filename} → ${t.repo?.name || t.repo?.path}`)
            .join("、");
          const cleanSuffix =
            autoCleanedCount > 0 ? `（已自动清理 ${autoCleanedCount} 个下载文件）` : "";
          patchState.statusText = `已成功应用 ${appliedCount} 个 Patch：${appliedDesc}${cleanSuffix}`;
          showToast(`已成功应用 ${appliedCount} 个 Patch：${appliedDesc}${cleanSuffix}`, 4200);
        }

        return {
          ok: blockedCount === 0 && appliedCount > 0,
          applied_count: appliedCount,
          blocked_count: blockedCount,
          results,
        };
      } catch (error) {
        patchState.errorText = `应用 Patch 失败：${error?.message ?? "relay 无响应"}`;
        patchState.statusText = "";
        return { ok: false, error: error?.message ?? "request_failed" };
      } finally {
        patchState.applying = false;
        renderHud();
      }
    }

    function itemSupportsMakeAll(item) {
      return Boolean(item?.repo?.path && item?.repo?.has_make_all === true);
    }

    async function runPatchMakeAll(item, { repoOverride = null } = {}) {
      const repo = repoOverride || item?.repo;
      if (!repo?.path || repo?.has_make_all !== true) {
        return { ok: false, error: "no_make_all" };
      }
      if (patchState.making || patchState.applying || patchState.deleting) {
        return { ok: false, error: "busy" };
      }

      patchState.making = true;
      patchState.makingKey = item?.key ?? null;
      patchState.errorText = "";
      patchState.statusText = `正在 ${repo.name || repo.path} 中执行 make all…`;
      if (item) {
        item.makeStatus = "running";
        item.makeSummary = "";
        item.makeDetail = "";
      }
      renderHud();

      try {
        const res = await relay.relayPost(
          "/api/patches/make-all",
          { repo_path: repo.path, timeout_ms: MAKE_ALL_TIMEOUT_MS },
          MAKE_ALL_TIMEOUT_MS + 15000,
        );
        const durationSec =
          typeof res.duration_ms === "number" ? `${(res.duration_ms / 1000).toFixed(1)}s` : "";
        if (res.ok && res.passed) {
          const summary = `make all 通过${durationSec ? ` (${durationSec})` : ""}`;
          if (item) {
            item.makeStatus = "passed";
            item.makeSummary = summary;
            item.makeDetail = "";
          }
          patchState.statusText = `${repo.name || repo.path}：${summary}`;
          patchState.errorText = "";
          showToast(`${repo.name || repo.path}：${summary}`, 3600);
          reportDiag("patch_make_all", {
            repo: repo.path,
            passed: true,
            duration_ms: res.duration_ms ?? null,
          });
          return { ok: true, passed: true, ...res };
        }

        const reason = res.timed_out
          ? "超时"
          : res.exit_code !== null && res.exit_code !== undefined
            ? `exit ${res.exit_code}`
            : res.error || "执行失败";
        const summary = `make all 失败（${reason}${durationSec ? `，${durationSec}` : ""}）`;
        const detail = [res.stderr, res.stdout, res.detail]
          .map((s) => String(s || "").trim())
          .filter(Boolean)
          .join("\n")
          .slice(0, 4000);
        if (item) {
          item.makeStatus = "failed";
          item.makeSummary = summary;
          item.makeDetail = detail;
        }
        patchState.errorText = `${repo.name || repo.path}：${summary}`;
        patchState.statusText = "";
        showToast(`${repo.name || repo.path}：${summary}`, 4200);
        reportDiag("patch_make_all", {
          repo: repo.path,
          passed: false,
          exit_code: res.exit_code ?? null,
          error: res.error ?? null,
        });
        return { ok: false, passed: false, ...res };
      } catch (error) {
        const msg = `执行 make all 失败：${error?.message ?? "relay 无响应"}`;
        if (item) {
          item.makeStatus = "failed";
          item.makeSummary = msg;
          item.makeDetail = "";
        }
        patchState.errorText = msg;
        patchState.statusText = "";
        showToast(msg, 3800);
        return { ok: false, passed: false, error: error?.message ?? "request_failed" };
      } finally {
        patchState.making = false;
        patchState.makingKey = null;
        renderHud();
      }
    }

    async function applyAndMakeAllPatchItem(itemKey) {
      const item = patchState.items.find((i) => i.key === itemKey);
      if (!item) return { ok: false, error: "not_found" };
      if (!itemSupportsMakeAll(item)) return { ok: false, error: "no_make_all" };

      const isAlreadyApplied = !item.applied && item.check?.status === "already_applied";
      if (item.applied || isAlreadyApplied) {
        return runPatchMakeAll(item);
      }

      const repoSnapshot = item.repo;
      const applyRes = await applyPatchItems([itemKey]);
      if (!applyRes?.ok || Number(applyRes.applied_count ?? 0) <= 0) {
        return { ok: false, error: applyRes?.error || "patch_apply_failed", apply: applyRes };
      }

      const currentItem = patchState.items.find((i) => i.key === itemKey) ?? null;
      const targetRepo = currentItem?.repo ?? repoSnapshot;
      if (!targetRepo?.path || targetRepo.has_make_all !== true) {
        return { ok: false, error: "no_make_all", apply: applyRes };
      }
      const makeRes = await runPatchMakeAll(currentItem, { repoOverride: targetRepo });
      return { ok: Boolean(makeRes.ok), apply: applyRes, make: makeRes };
    }

    async function openPatchRepoTerminal(item) {
      const repoPath = item?.repo?.path;
      if (!repoPath) return { ok: false, error: "missing_repo" };
      patchState.openingTerminalKey = item.key ?? null;
      patchState.errorText = "";
      renderHud();
      try {
        const res = await relay.relayPost("/api/patches/open-terminal", { repo_path: repoPath }, 10000);
        if (!res.ok) {
          patchState.errorText = `打开终端失败：${res.detail || res.error || `HTTP ${res.status}`}`;
          showToast(patchState.errorText, 3600);
          return { ok: false, error: res.error || "open_terminal_failed", detail: res.detail || "" };
        }
        const label = item.repo?.name || repoPath;
        showToast(`已在终端打开 ${label}`, 2400);
        return { ok: true, ...res };
      } catch (error) {
        patchState.errorText = `打开终端失败：${error?.message ?? "relay 无响应"}`;
        showToast(patchState.errorText, 3600);
        return { ok: false, error: error?.message ?? "request_failed" };
      } finally {
        patchState.openingTerminalKey = null;
        renderHud();
      }
    }

    function renderPatchCard() {
      const busy =
        patchState.loading || patchState.applying || patchState.deleting || patchState.making;
      const cleanItems = patchState.items.filter(
        (i) => !i.applied && i.check?.can_apply && i.repo?.path,
      );
      const selectableClean = cleanItems.filter((i) => i.selected);
      const obsoleteItems = patchState.items.filter((i) => isObsoletePatchItem(i));
      const hasLocal = patchState.items.some((i) => i.source === "local");

      const fileInput = domEl("input", {
        type: "file",
        accept: ".patch,.diff,text/plain",
        multiple: true,
        style: "display:none;",
        onChange: (ev) => {
          const picked = ev.target?.files;
          if (picked && picked.length > 0) {
            inspectLocalPatchFiles(picked);
          }
          try {
            ev.target.value = "";
          } catch {
            /* ignore */
          }
        },
      });

      const head = domEl(
        "div",
        { className: "gw-head" },
        domEl("span", {}, "应用 Git Patch 到本地仓库"),
        domEl(
          "div",
          { style: "display:flex;align-items:center;gap:4px;" },
          domEl(
            "button",
            {
              type: "button",
              className: "gw-btn",
              disabled: busy,
              onClick: () => fileInput.click(),
            },
            "选择 .patch",
          ),
          domEl(
            "button",
            {
              type: "button",
              className: "gw-btn",
              disabled: busy,
              onClick: () => refreshDownloadPatches(),
            },
            patchState.loading ? "检测中…" : "刷新下载",
          ),
          domEl(
            "button",
            {
              type: "button",
              className: "gw-close",
              "aria-label": "关闭应用 Patch 面板",
              onClick: () => closePanel(PANEL_ID),
            },
            "×",
          ),
        ),
      );

      const dropzone = domEl(
        "div",
        { className: `gw-patch-dropzone${patchState.dragOver ? " gw-dragover" : ""}` },
        patchState.dragOver
          ? "松开鼠标即可导入并检测 .patch 文件"
          : patchState.scanDirs.length > 0
            ? `自动扫描 ${patchState.scanDirs.join("、")} 中的 *.patch，也可拖拽 .patch 文件到此面板`
            : "点击「选择 .patch」或拖拽 *.patch 文件到此面板，自动匹配仓库并检测冲突",
      );

      let toolbar = null;
      if (patchState.items.length > 0) {
        const summaryParts = [`共 ${patchState.items.length} 个`];
        if (cleanItems.length > 0) summaryParts.push(`${cleanItems.length} 可应用`);
        if (obsoleteItems.length > 0) summaryParts.push(`${obsoleteItems.length} 已失效`);
        const summaryChildren = [domEl("span", {}, summaryParts.join(" · "))];
        if (cleanItems.length >= 2 && !busy) {
          const allSelected = selectableClean.length === cleanItems.length;
          summaryChildren.push(
            domEl(
              "button",
              {
                type: "button",
                className: "gw-patch-link-btn",
                onClick: () => {
                  for (const item of cleanItems) item.selected = !allSelected;
                  renderHud();
                },
              },
              allSelected ? "全不选" : "全选可应用",
            ),
          );
        }

        const toolbarActions = [];
        if (obsoleteItems.length > 0) {
          toolbarActions.push(
            domEl(
              "button",
              {
                type: "button",
                className: "gw-btn",
                disabled: busy,
                title: "删除所有已应用、重复、冲突或无效的旧 Patch 文件",
                onClick: () => cleanupPatchItems(obsoleteItems.map((i) => i.key)),
              },
              patchState.deleting ? "清理中…" : `清理已失效 (${obsoleteItems.length})`,
            ),
          );
        }
        toolbarActions.push(
          domEl(
            "button",
            {
              type: "button",
              className: `gw-btn${patchState.confirmClearAll ? " gw-btn-danger" : ""}`,
              disabled: busy,
              title: patchState.confirmClearAll
                ? "再次点击确认清空全部 Patch（将删除下载目录中的对应 .patch 文件）"
                : "一键清空列表中全部 Patch（将删除下载目录中的对应 .patch 文件）",
              onClick: () => {
                if (!patchState.confirmClearAll) {
                  patchState.confirmClearAll = true;
                  patchState.confirmClearTimer = setTimeout(() => {
                    patchState.confirmClearAll = false;
                    patchState.confirmClearTimer = null;
                    renderHud();
                  }, 4000);
                  renderHud();
                  return;
                }
                cleanupPatchItems(patchState.items.map((i) => i.key));
              },
            },
            patchState.confirmClearAll ? `确认清空 (${patchState.items.length})?` : "清空全部",
          ),
        );

        toolbar = domEl(
          "div",
          { className: "gw-patch-toolbar" },
          domEl("div", { className: "gw-patch-toolbar-summary" }, summaryChildren),
          domEl("div", { className: "gw-patch-toolbar-actions" }, toolbarActions),
        );
      }

      const listChildren = [];
      if (patchState.loading && !patchState.loaded) {
        listChildren.push(domEl("div", { className: "gw-meta" }, "正在扫描并检测本地 Patch…"));
      } else if (patchState.items.length === 0) {
        listChildren.push(
          domEl(
            "div",
            { className: "gw-meta" },
            "暂未发现 *.patch 文件，请下载 Gemini 交付的补丁或点击「选择 .patch」",
          ),
        );
      } else {
        for (const item of patchState.items) {
          const isConflict = !item.applied && (item.blocked || item.check?.status === "conflict");
          const isAlreadyApplied = !item.applied && item.check?.status === "already_applied";
          const canApply = !item.applied && Boolean(item.check?.can_apply && item.repo?.path);

          const cb = domEl("input", {
            type: "checkbox",
            checked: item.selected && canApply,
            disabled: !canApply || busy,
            onChange: (ev) => {
              item.selected = Boolean(ev.target.checked);
              renderHud();
            },
          });
          cb.checked = item.selected && canApply;

          const files = Array.isArray(item.summary?.files) ? item.summary.files : [];
          const fileCount = files.length;
          const statsText =
            fileCount > 0
              ? `${fileCount} 文件 · +${item.summary.additions || 0} / -${item.summary.deletions || 0}`
              : "";
          const relTimeText = formatRelativeTime(item.mtime_ms);
          const sizeText = item.size > 0 ? formatBytesCompact(item.size) : "";
          const filesExpanded = patchState.expandedFiles.has(item.key);

          const repoOptions = [
            domEl("option", { value: "" }, item.repo ? "— 切换目标仓库 —" : "请选择目标仓库…"),
            ...patchState.repos.map((r) => {
              const opt = domEl("option", { value: r.path }, `${r.name} (${r.path})`);
              if (item.repo?.path === r.path) opt.selected = true;
              return opt;
            }),
          ];
          const repoSelect = domEl(
            "select",
            {
              className: "gw-patch-select",
              disabled: item.applied || busy,
              onChange: (ev) => {
                const nextRepo = ev.target.value;
                if (nextRepo) overridePatchRepo(item.key, nextRepo);
              },
            },
            repoOptions,
          );
          if (item.repo?.path) repoSelect.value = item.repo.path;

          const reasonText = matchReasonLabel(item.match_reason);
          const itemChildren = [
            domEl(
              "div",
              { className: "gw-patch-head" },
              cb,
              domEl("span", { className: "gw-patch-head-name" }, item.filename),
              domEl("span", { className: "gw-pack-tag" }, item.source === "local" ? "本地" : "下载"),
              domEl(
                "button",
                {
                  type: "button",
                  className: "gw-patch-del",
                  disabled: busy,
                  "aria-label": `清理 ${item.filename}`,
                  title:
                    item.source === "download" && item.file_path
                      ? `删除下载文件 ${item.file_path}`
                      : "从列表移除此本地 Patch",
                  onClick: (ev) => {
                    ev.stopPropagation?.();
                    cleanupPatchItems([item.key]);
                  },
                },
                "×",
              ),
            ),
            domEl(
              "div",
              { className: "gw-patch-meta" },
              statsText
                ? domEl(
                    "button",
                    {
                      type: "button",
                      className: "gw-patch-files-btn",
                      title: filesExpanded ? "收起改动文件列表" : "点击查看改动文件列表",
                      onClick: () => {
                        if (patchState.expandedFiles.has(item.key)) {
                          patchState.expandedFiles.delete(item.key);
                        } else {
                          patchState.expandedFiles.add(item.key);
                        }
                        renderHud();
                      },
                    },
                    `${statsText} ${filesExpanded ? "▴" : "▾"}`,
                  )
                : null,
              relTimeText ? domEl("span", {}, relTimeText) : null,
              sizeText ? domEl("span", {}, sizeText) : null,
              reasonText ? domEl("span", {}, reasonText) : null,
              item.strip_level === 2 ? domEl("span", {}, "自动 -p2") : null,
            ),
            filesExpanded && files.length > 0
              ? domEl(
                  "div",
                  { className: "gw-patch-files-list" },
                  files.map((fp) => domEl("div", {}, fp)),
                )
              : null,
            (() => {
              const hasMakeAll = itemSupportsMakeAll(item);
              const isAppliedState = item.applied || isAlreadyApplied;
              const isMakingThis = patchState.making && patchState.makingKey === item.key;
              const makeLabel = !hasMakeAll
                ? "无 make all"
                : isMakingThis
                  ? "make all…"
                  : isAppliedState
                    ? "make all"
                    : "应用 && make all";
              const makeDisabled = !hasMakeAll || busy || (!isAppliedState && !canApply);
              const makeTitle = !hasMakeAll
                ? "该项目不存在支持 make all 的 Makefile"
                : isAppliedState
                  ? "在项目目录执行 make all"
                  : "应用此 Patch 并在项目目录执行 make all";
              const termDisabled =
                !item.repo?.path ||
                patchState.loading ||
                patchState.openingTerminalKey === item.key;

              return domEl(
                "div",
                { className: "gw-patch-repo-row" },
                repoSelect,
                !item.applied
                  ? domEl(
                      "button",
                      {
                        type: "button",
                        className: "gw-btn",
                        disabled: !canApply || busy,
                        onClick: () => applyPatchItems([item.key]),
                      },
                      "应用",
                    )
                  : null,
                domEl(
                  "button",
                  {
                    type: "button",
                    className: `gw-btn gw-patch-make-btn${!hasMakeAll ? " gw-patch-make-unsupported" : ""}`,
                    "data-patch-action": "make-all",
                    disabled: makeDisabled,
                    title: makeTitle,
                    onClick: () =>
                      isAppliedState ? runPatchMakeAll(item) : applyAndMakeAllPatchItem(item.key),
                  },
                  makeLabel,
                ),
                domEl(
                  "button",
                  {
                    type: "button",
                    className: "gw-btn gw-patch-term-btn",
                    "data-patch-action": "open-terminal",
                    "aria-label": "在默认终端打开项目目录",
                    title: item.repo?.path
                      ? `在默认终端打开 ${item.repo.path}`
                      : "请先选择目标仓库",
                    disabled: termDisabled,
                    onClick: () => openPatchRepoTerminal(item),
                  },
                  createTerminalIcon(),
                ),
              );
            })(),
          ];

          if (item.applied) {
            itemChildren.push(
              domEl(
                "div",
                { className: "gw-patch-ok" },
                `已成功应用到 ${item.repo?.name || item.repo?.path}`,
              ),
            );
          } else if (isConflict) {
            itemChildren.push(
              domEl("div", { className: "gw-patch-err" }, "检测到冲突，已阻止应用："),
            );
            const detailText = item.applyDetail || item.check?.detail || "git apply --check 失败";
            itemChildren.push(domEl("pre", { className: "gw-patch-detail" }, detailText));
          } else if (isAlreadyApplied) {
            itemChildren.push(
              domEl(
                "div",
                {
                  className:
                    item.check?.applied_source === "history" ? "gw-patch-ok" : "gw-patch-warn",
                },
                item.check?.detail || "该补丁似乎已应用过，已阻止重复应用",
              ),
            );
          } else if (canApply) {
            itemChildren.push(domEl("div", { className: "gw-patch-ok" }, "校验通过，可无冲突应用"));
            if (item.check?.previously_applied_at) {
              const prevWhen = formatRelativeTime(Date.parse(item.check.previously_applied_at));
              itemChildren.push(
                domEl(
                  "div",
                  { className: "gw-patch-warn" },
                  `提示：该补丁曾${prevWhen ? `于 ${prevWhen} ` : ""}应用过，当前仓库可重新应用`,
                ),
              );
            }
            if (item.check?.dirty_touched_files?.length > 0) {
              itemChildren.push(
                domEl(
                  "div",
                  { className: "gw-patch-warn" },
                  `提示：目标文件已有本地未提交改动（${item.check.dirty_touched_files.length} 项）`,
                ),
              );
            }
          } else {
            itemChildren.push(
              domEl(
                "div",
                { className: "gw-patch-warn" },
                item.applyDetail || item.check?.detail || "请先选择对应的目标仓库",
              ),
            );
          }

          if (item.makeStatus === "running") {
            itemChildren.push(domEl("div", { className: "gw-meta" }, "正在执行 make all…"));
          } else if (item.makeStatus === "passed" && item.makeSummary) {
            itemChildren.push(domEl("div", { className: "gw-patch-ok" }, item.makeSummary));
          } else if (item.makeStatus === "failed" && item.makeSummary) {
            itemChildren.push(domEl("div", { className: "gw-patch-err" }, item.makeSummary));
            if (item.makeDetail) {
              itemChildren.push(domEl("pre", { className: "gw-patch-detail" }, item.makeDetail));
            }
          }

          listChildren.push(
            domEl(
              "div",
              {
                className: `gw-patch-item${isConflict ? " gw-patch-conflict" : ""}${item.applied ? " gw-patch-applied" : ""}`,
                "data-patch-file": item.filename,
              },
              itemChildren,
            ),
          );
        }
      }

      const autoCleanCheckbox = domEl("input", {
        type: "checkbox",
        checked: patchState.autoCleanAfterApply,
        disabled: busy,
        onChange: (ev) => {
          setPatchAutoClean(Boolean(ev.target.checked));
        },
      });
      autoCleanCheckbox.checked = patchState.autoCleanAfterApply;

      const autoCleanRow = domEl(
        "label",
        {
          className: "gw-pack-option",
          title: "勾选后，应用成功时自动删除下载目录中对应的 .patch 文件",
        },
        autoCleanCheckbox,
        domEl("span", {}, "应用成功后自动删除下载目录中的 .patch"),
      );

      const actions = [
        domEl(
          "button",
          {
            type: "button",
            className: "gw-btn gw-btn-primary",
            disabled: busy || selectableClean.length === 0,
            onClick: () => applyPatchItems(),
          },
          patchState.applying
            ? "应用中…"
            : `应用选中 Patch${selectableClean.length > 0 ? ` (${selectableClean.length})` : ""}`,
        ),
      ];
      if (hasLocal && !busy) {
        actions.push(
          domEl(
            "button",
            {
              type: "button",
              className: "gw-btn",
              onClick: () => {
                patchState.items = patchState.items.filter((i) => i.source !== "local");
                renderHud();
              },
            },
            "清空本地选择",
          ),
        );
      }

      const bodyChildren = [
        fileInput,
        head,
        dropzone,
        toolbar,
        domEl("div", { className: "gw-patch-list" }, listChildren),
        autoCleanRow,
      ].filter(Boolean);
      if (patchState.statusText) {
        bodyChildren.push(domEl("div", { className: "gw-pack-status" }, patchState.statusText));
      }
      if (patchState.errorText) {
        bodyChildren.push(domEl("div", { className: "gw-pack-error" }, patchState.errorText));
      }
      bodyChildren.push(domEl("div", { className: "gw-actions" }, actions));

      return domEl(
        "div",
        {
          className: "gw-card gw-patch-card",
          onDragenter: (ev) => {
            ev.preventDefault?.();
            if (!patchState.dragOver) {
              patchState.dragOver = true;
              renderHud();
            }
          },
          onDragover: (ev) => {
            ev.preventDefault?.();
          },
          onDragleave: (ev) => {
            if (ev.target === ev.currentTarget && patchState.dragOver) {
              patchState.dragOver = false;
              renderHud();
            }
          },
          onDrop: (ev) => {
            ev.preventDefault?.();
            patchState.dragOver = false;
            const dropped = ev.dataTransfer?.files;
            if (dropped && dropped.length > 0) {
              inspectLocalPatchFiles(dropped);
            } else {
              renderHud();
            }
          },
        },
        bodyChildren,
      );
    }

    onStorage(PATCH_AUTO_CLEAN_KEY, (event) => {
      patchAutoClean = event.newValue === "1";
      patchState.autoCleanAfterApply = patchAutoClean;
      renderHud();
    });

    onBackendChange?.((ev) => {
      if (!ev || ev.prevPort === ev.nextPort) return;
      listReqSeq += 1;
      patchState.loading = false;
      loadingPort = null;
      patchState.loaded = false;
      patchState.scanDirs = [];
      patchState.repos = [];
      patchState.items = [];
      patchState.expandedFiles.clear();
      patchState.errorText = "";
      patchState.statusText = "";
      clearConfirmClearAll();
      if (isPanelOpen(PANEL_ID)) {
        refreshDownloadPatches();
      }
    });

    registerPanel(PANEL_ID, renderPatchCard, {
      onClose() {
        clearConfirmClearAll();
        patchState.dragOver = false;
      },
    });

    registerDockItem({
      id: "patch-apply",
      order: 40,
      type: "button",
      render: ({ busy }) =>
        domEl(
          "button",
          {
            type: "button",
            className: "gw-dock-btn",
            disabled: busy || patchState.applying,
            title: "扫描或选择 Gemini 交付的 *.patch 文件，自动匹配本地仓库并检测冲突后应用",
            onClick: togglePatchPanel,
          },
          "应用 Patch",
        ),
    });

    return {
      testHooks: {
        togglePatchPanel,
        refreshDownloadPatches,
        inspectLocalPatchFiles,
        overridePatchRepo,
        applyPatchItems,
        itemSupportsMakeAll,
        runPatchMakeAll,
        applyAndMakeAllPatchItem,
        openPatchRepoTerminal,
        cleanupPatchItems,
        isObsoletePatchItem,
        setPatchAutoClean,
        getPatchState: () => patchState,
      },
    };
  },
};
