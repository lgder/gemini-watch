export default {
  name: "repo-pack",
  order: 30,
  descriptionFragment: "本地仓库打包上传（含最近使用置顶、自动切换任务模式并附带 Patch 交付指令）",

  register(ctx) {
    const {
      dom,
      composer,
      relay,
      showToast,
      renderHud,
      reportDiag,
      openPanel,
      closePanel,
      isPanelOpen,
      registerPanel,
      registerDockItem,
      onBackendChange,
    } = ctx;
    const { domEl, formatBytesCompact, formatRelativeTime } = dom;
    const {
      attachFilesToComposer,
      createArchiveFile,
      insertIntoComposer,
      switchToTaskMode,
    } = composer;

    const PANEL_ID = "repo-pack";

    const packState = {
      get open() {
        return isPanelOpen(PANEL_ID);
      },
      set open(val) {
        if (val) openPanel(PANEL_ID);
        else closePanel(PANEL_ID);
      },
      loading: false,
      packing: false,
      loaded: false,
      groups: [],
      items: [],
      selected: new Set(),
      filterText: "",
      manualPath: "",
      includePatchPrompt: true,
      statusText: "",
      errorText: "",
    };

    let listReqSeq = 0;
    let loadingPort = null;

    async function refreshRepoList({ silent = false } = {}) {
      const reqPort = relay.getActivePort();
      if (packState.loading && loadingPort === reqPort) return;
      const seq = ++listReqSeq;
      loadingPort = reqPort;
      packState.loading = true;
      packState.errorText = "";
      if (!silent) renderHud();
      try {
        const res = await relay.relayGet("/api/repos", 8000, reqPort);
        if (seq !== listReqSeq || reqPort !== relay.getActivePort()) return;
        if (!res.ok) {
          packState.errorText = `加载项目列表失败：${res.error || `HTTP ${res.status}`}`;
          return;
        }
        packState.groups = Array.isArray(res.groups) ? res.groups : [];
        packState.items = Array.isArray(res.items) ? res.items : [];
        packState.loaded = true;
      } catch (error) {
        if (seq !== listReqSeq || reqPort !== relay.getActivePort()) return;
        packState.errorText = `无法连接本机 relay：${error?.message ?? "unknown"}`;
      } finally {
        if (seq === listReqSeq) {
          packState.loading = false;
          loadingPort = null;
          renderHud();
        }
      }
    }

    function togglePackPanel() {
      const willOpen = !isPanelOpen(PANEL_ID);
      packState.errorText = "";
      packState.statusText = "";
      if (willOpen) {
        openPanel(PANEL_ID);
        if (!packState.loaded) {
          refreshRepoList();
        }
      } else {
        closePanel(PANEL_ID);
      }
    }

    async function addCustomRepoPath(rawPath) {
      const trimmed = String(rawPath ?? "").trim();
      if (!trimmed) return { ok: false, error: "empty_path" };
      packState.errorText = "";
      renderHud();
      const targetPort = relay.getActivePort();
      try {
        const res = await relay.relayPost("/api/repos/custom", { path: trimmed }, 8000, targetPort);
        if (targetPort !== relay.getActivePort()) return res;
        if (!res.ok) {
          packState.errorText =
            res.error === "bad_cwd"
              ? `路径不存在或不是目录：${res.path || trimmed}`
              : res.error === "cwd_not_allowed"
                ? `路径不在允许根目录下：${res.path || trimmed}`
                : `添加失败：${res.error || `HTTP ${res.status}`}`;
          renderHud();
          return res;
        }
        const addedPath = res.item?.path || trimmed;
        packState.selected.add(addedPath);
        packState.manualPath = "";
        await refreshRepoList({ silent: true });
        showToast(`已记录并选中：${addedPath}`, 2000);
        return { ok: true, path: addedPath };
      } catch (error) {
        packState.errorText = `添加失败：${error?.message ?? "relay 无响应"}`;
        renderHud();
        return { ok: false, error: error?.message ?? "request_failed" };
      }
    }

    async function removeCustomRepoPath(targetPath) {
      const targetPort = relay.getActivePort();
      try {
        const res = await relay.relayPost(
          "/api/repos/custom/remove",
          { path: targetPath },
          8000,
          targetPort,
        );
        if (targetPort !== relay.getActivePort()) return;
        if (!res.ok) {
          packState.errorText = `移除失败：${res.error || `HTTP ${res.status}`}`;
          renderHud();
          return;
        }
        packState.selected.delete(targetPath);
        await refreshRepoList({ silent: true });
      } catch (error) {
        packState.errorText = `移除失败：${error?.message ?? "relay 无响应"}`;
        renderHud();
      }
    }

    function buildPatchDeliveryPrompt(packedMetas) {
      const list = Array.isArray(packedMetas) ? packedMetas : [];
      const repoLines = list.map((item) => {
        const stem = item.stem || String(item.filename || "repo").replace(/\.zip$/i, "");
        const zipName = item.filename || `${stem}.zip`;
        return `- ${zipName} → \`${stem}.patch\` 或 \`${stem}--<说明>.patch\``;
      });
      if (repoLines.length === 0) {
        return [
          "",
          "",
          "[Patch 交付约定]",
          "完成后按仓库分别交付标准 `git diff` 补丁文件（不重打包），命名为 `<repo>.patch` 或 `<repo>--<说明>.patch`，路径相对仓库根目录（不含外层 `<repo>/` 前缀），首行加 `# repo: <repo>`。",
        ].join("\n");
      }
      return [
        "",
        "",
        "[Patch 交付约定]",
        "完成后按仓库分别交付标准 `git diff` 补丁文件（不重打包），路径相对仓库根目录（不含外层 `<repo>/` 前缀），首行加 `# repo: <repo>`：",
        ...repoLines,
      ].join("\n");
    }

    async function packAndUploadSelectedRepos() {
      if (packState.packing) return { ok: false, error: "busy" };
      const manualTrimmed = packState.manualPath.trim();
      const targets = [...packState.selected];
      const manualAdded = Boolean(manualTrimmed && !targets.includes(manualTrimmed));
      if (manualAdded) targets.push(manualTrimmed);

      if (targets.length === 0) {
        packState.errorText = "请先选择至少一个项目，或输入项目路径";
        renderHud();
        return { ok: false, error: "nothing_selected" };
      }

      packState.packing = true;
      packState.errorText = "";
      packState.statusText = "正在切换到任务模式…";
      renderHud();

      const targetPort = relay.getActivePort();
      try {
        const modeRes = await switchToTaskMode();

        const packedFiles = [];
        const packedMetas = [];
        const summaries = [];
        const failures = [];

        for (let i = 0; i < targets.length; i += 1) {
          const targetPath = targets[i];
          const isManual = manualAdded && targetPath === manualTrimmed;
          const shortName = targetPath.split(/[\\/]/).filter(Boolean).pop() || targetPath;
          packState.statusText = `正在打包 (${i + 1}/${targets.length})：${shortName}…`;
          renderHud();

          try {
            const res = await relay.relayPostBinary(
              "/api/repos/pack",
              {
                path: targetPath,
                remember: isManual,
              },
              60000,
              targetPort,
            );
            if (!res.ok || !res.buffer) {
              failures.push(`${shortName}: ${res.error || `HTTP ${res.status}`}`);
              continue;
            }
            const filename = res.headers["x-pack-filename"] || `${shortName}.zip`;
            const stem = res.headers["x-pack-stem"] || filename.replace(/\.zip$/i, "");
            const zipBytes = Number(res.headers["x-pack-zip-bytes"] || res.buffer.byteLength || 0);
            const fileCount = Number(res.headers["x-pack-files"] || 0);
            const skippedLarge = Number(res.headers["x-pack-skipped-large"] || 0);
            packedFiles.push(createArchiveFile(res.buffer, filename));
            packedMetas.push({ filename, stem, path: targetPath });
            summaries.push(
              `${filename} (${formatBytesCompact(zipBytes)}, ${fileCount} 文件${skippedLarge > 0 ? `, 跳过 ${skippedLarge} 大文件` : ""})`,
            );
            if (isManual) {
              packState.manualPath = "";
            }
          } catch (error) {
            failures.push(`${shortName}: ${error?.message ?? "pack_failed"}`);
          }
        }

        if (packedFiles.length > 0 || manualAdded) {
          refreshRepoList({ silent: true }).catch(() => {});
        }

        if (packedFiles.length === 0) {
          packState.errorText = `打包失败：${failures.join("；")}`;
          packState.statusText = "";
          renderHud();
          return { ok: false, error: "all_pack_failed", failures };
        }

        packState.statusText = `正在上传 ${packedFiles.length} 个压缩包到输入框…`;
        renderHud();

        const uploadRes = await attachFilesToComposer(packedFiles);
        if (!uploadRes.ok) {
          packState.errorText = `上传失败：${uploadRes.error}`;
          packState.statusText = "";
          renderHud();
          return { ok: false, error: uploadRes.error, mode: modeRes };
        }

        let promptRes = { ok: false, skipped: true };
        if (packState.includePatchPrompt) {
          const promptText = buildPatchDeliveryPrompt(packedMetas);
          promptRes = await insertIntoComposer(promptText, {
            append: true,
            autoSend: false,
            caretPosition: "leading-blank",
            caretMarker: "[Patch 交付约定]",
          });
        }

        reportDiag(
          "repo_pack_uploaded",
          {
            count: packedFiles.length,
            files: packedFiles.map((f) => f.name),
            via: uploadRes.via,
            task_mode: modeRes,
            prompt_injected: promptRes.ok === true,
            failures,
          },
          targetPort,
        );

        const modePrefix = modeRes.switched
          ? "已切至任务模式并"
          : modeRes.alreadyTask
            ? "任务模式下已"
            : "已";
        const modeHint = !modeRes.ok ? "（未自动识别任务模式入口，请确认模式）" : "";

        if (failures.length > 0) {
          packState.errorText = `部分项目打包失败：${failures.join("；")}`;
          packState.statusText = `${modePrefix}上传 ${packedFiles.length} 个：${summaries.join("、")}`;
          renderHud();
        } else {
          packState.selected.clear();
          packState.statusText = "";
          packState.errorText = "";
          closePanel(PANEL_ID);
          showToast(
            `${modePrefix}上传 ${packedFiles.length} 个压缩包：${summaries.join("、")}${modeHint}`,
            4200,
          );
        }
        return {
          ok: true,
          count: packedFiles.length,
          files: packedFiles.map((f) => f.name),
          via: uploadRes.via,
          mode: modeRes,
          prompt_injected: promptRes.ok === true,
          failures,
        };
      } finally {
        packState.packing = false;
        renderHud();
      }
    }

    function renderPackCard() {
      const filterKw = packState.filterText.trim().toLowerCase();
      const selectedCount =
        packState.selected.size +
        (packState.manualPath.trim() && !packState.selected.has(packState.manualPath.trim())
          ? 1
          : 0);

      const head = domEl(
        "div",
        { className: "gw-head" },
        domEl("span", {}, `打包本地仓库上传${selectedCount > 0 ? `（已选 ${selectedCount}）` : ""}`),
        domEl(
          "div",
          { style: "display:flex;align-items:center;gap:4px;" },
          domEl(
            "button",
            {
              type: "button",
              className: "gw-btn",
              disabled: packState.loading || packState.packing,
              onClick: () => refreshRepoList(),
            },
            packState.loading ? "扫描中…" : "刷新",
          ),
          domEl(
            "button",
            {
              type: "button",
              className: "gw-close",
              "aria-label": "关闭打包面板",
              onClick: () => closePanel(PANEL_ID),
            },
            "×",
          ),
        ),
      );

      const searchInput = domEl("input", {
        type: "text",
        className: "gw-pack-search",
        placeholder: "筛选项目名或路径…",
        value: packState.filterText,
        style: "margin-top:8px;",
        onInput: (ev) => {
          packState.filterText = ev.target.value;
          renderHud();
        },
      });
      searchInput.value = packState.filterText;

      const listChildren = [];
      if (packState.loading && !packState.loaded) {
        listChildren.push(domEl("div", { className: "gw-meta" }, "正在扫描本地项目目录…"));
      } else {
        for (const group of packState.groups) {
          const visibleItems = (group.items || []).filter((item) => {
            if (!filterKw) return true;
            return (
              String(item.name || "")
                .toLowerCase()
                .includes(filterKw) ||
              String(item.path || "")
                .toLowerCase()
                .includes(filterKw)
            );
          });
          if (visibleItems.length === 0) continue;
          const chips = visibleItems.map((item) => {
            const isSelected = packState.selected.has(item.path);
            const chipChildren = [domEl("span", {}, item.name)];
            if (!item.exists) {
              chipChildren.push(domEl("span", { className: "gw-pack-tag" }, "(不存在)"));
            } else if (item.is_detached_worktree) {
              chipChildren.push(domEl("span", { className: "gw-pack-tag" }, "worktree"));
            } else if (item.is_bare_git) {
              chipChildren.push(domEl("span", { className: "gw-pack-tag" }, "bare"));
            }
            if (item.custom && group.id !== "recent") {
              chipChildren.push(
                domEl(
                  "button",
                  {
                    type: "button",
                    className: "gw-pack-del",
                    title: "移除此自定义路径",
                    "aria-label": `移除 ${item.name}`,
                    onClick: (ev) => {
                      ev.stopPropagation?.();
                      removeCustomRepoPath(item.path);
                    },
                  },
                  "×",
                ),
              );
            }
            const workTreeHint = item.work_tree ? ` · 工作区 ${item.work_tree}` : "";
            const recentTimeHint = item.packed_at
              ? ` · 最近使用 ${formatRelativeTime(item.packed_at)}`
              : "";
            return domEl(
              "div",
              {
                role: "checkbox",
                "aria-checked": isSelected ? "true" : "false",
                "data-repo-path": item.path,
                className: `gw-pack-chip${isSelected ? " gw-selected" : ""}${item.exists ? "" : " gw-missing"}`,
                title: `${item.path}${workTreeHint}${recentTimeHint}${item.exists ? "" : "（本地目录不存在）"}`,
                onClick: () => {
                  if (!item.exists || packState.packing) return;
                  if (packState.selected.has(item.path)) packState.selected.delete(item.path);
                  else packState.selected.add(item.path);
                  renderHud();
                },
              },
              chipChildren,
            );
          });
          listChildren.push(
            domEl(
              "div",
              { className: "gw-pack-group" },
              domEl("div", { className: "gw-pack-group-title" }, group.label),
              domEl("div", { className: "gw-pack-items" }, chips),
            ),
          );
        }
        if (listChildren.length === 0 && packState.loaded) {
          listChildren.push(
            domEl("div", { className: "gw-meta" }, "无匹配项目，可在下方手动输入路径"),
          );
        }
      }

      const manualInput = domEl("input", {
        type: "text",
        className: "gw-pack-input",
        placeholder: "手动输入项目路径（如 ~/work/demo），自动本地记录",
        value: packState.manualPath,
        disabled: packState.packing,
        onInput: (ev) => {
          packState.manualPath = ev.target.value;
          renderHud();
        },
        onKeydown: (ev) => {
          if (ev.key === "Enter") {
            ev.preventDefault?.();
            addCustomRepoPath(packState.manualPath);
          }
        },
      });
      manualInput.value = packState.manualPath;

      const customRow = domEl(
        "div",
        { className: "gw-pack-custom-row" },
        manualInput,
        domEl(
          "button",
          {
            type: "button",
            className: "gw-btn",
            disabled: packState.packing,
            onClick: () => addCustomRepoPath(packState.manualPath),
          },
          "添加",
        ),
      );

      const actions = [
        domEl(
          "button",
          {
            type: "button",
            className: "gw-btn gw-btn-primary",
            disabled: packState.packing,
            onClick: () => packAndUploadSelectedRepos(),
          },
          packState.packing
            ? "打包上传中…"
            : `打包并上传${selectedCount > 0 ? ` (${selectedCount})` : ""}`,
        ),
      ];
      if (packState.selected.size > 0 && !packState.packing) {
        actions.push(
          domEl(
            "button",
            {
              type: "button",
              className: "gw-btn",
              onClick: () => {
                packState.selected.clear();
                renderHud();
              },
            },
            "清空选择",
          ),
        );
      }

      const promptCheckbox = domEl("input", {
        type: "checkbox",
        checked: packState.includePatchPrompt,
        disabled: packState.packing,
        onChange: (ev) => {
          packState.includePatchPrompt = Boolean(ev.target.checked);
          renderHud();
        },
      });
      promptCheckbox.checked = packState.includePatchPrompt;

      const promptOptionRow = domEl(
        "label",
        {
          className: "gw-pack-option",
          title: "上传压缩包后自动在输入框追加 Patch 文件名与 git diff 格式约定",
        },
        promptCheckbox,
        domEl("span", {}, "上传时附带 Patch 交付格式指令（方便自动回填仓库）"),
      );

      const bodyChildren = [
        head,
        searchInput,
        domEl("div", { className: "gw-pack-list" }, listChildren),
        customRow,
        promptOptionRow,
      ];
      if (packState.statusText) {
        bodyChildren.push(domEl("div", { className: "gw-pack-status" }, packState.statusText));
      }
      if (packState.errorText) {
        bodyChildren.push(domEl("div", { className: "gw-pack-error" }, packState.errorText));
      }
      bodyChildren.push(domEl("div", { className: "gw-actions" }, actions));
      return domEl("div", { className: "gw-card gw-pack-card" }, bodyChildren);
    }

    onBackendChange?.((ev) => {
      if (!ev || ev.prevPort === ev.nextPort) return;
      listReqSeq += 1;
      packState.loading = false;
      loadingPort = null;
      packState.loaded = false;
      packState.groups = [];
      packState.items = [];
      packState.selected.clear();
      packState.errorText = "";
      packState.statusText = "";
      if (isPanelOpen(PANEL_ID)) {
        refreshRepoList();
      }
    });

    registerPanel(PANEL_ID, renderPackCard);

    registerDockItem({
      id: "repo-pack",
      order: 30,
      type: "button",
      render: ({ busy }) =>
        domEl(
          "button",
          {
            type: "button",
            className: "gw-dock-btn",
            disabled: busy || packState.packing,
            title: "打包本地仓库为压缩包并上传到 Gemini（自动切换任务模式并附带 Patch 交付指令）",
            onClick: togglePackPanel,
          },
          "打包仓库",
        ),
    });

    return {
      testHooks: {
        togglePackPanel,
        refreshRepoList,
        addCustomRepoPath,
        removeCustomRepoPath,
        buildPatchDeliveryPrompt,
        packAndUploadSelectedRepos,
        getPackState: () => packState,
      },
    };
  },
};
