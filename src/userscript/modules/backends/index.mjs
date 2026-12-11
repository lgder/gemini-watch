export default {
  name: "backends",
  order: 5,
  descriptionFragment: "多端口 Relay 后端切换与按会话绑定",

  register(ctx) {
    const {
      dom,
      relay,
      showToast,
      renderHud,
      openPanel,
      closePanel,
      isPanelOpen,
      registerPanel,
      registerDockItem,
    } = ctx;
    const { domEl } = dom;

    const PANEL_ID = "backends";

    const state = {
      probing: false,
      editingPort: null,
      formPort: "",
      formName: "",
      errorText: "",
    };

    function formatPlatform(platform) {
      if (!platform) return "";
      switch (platform) {
        case "linux":
          return "Linux";
        case "darwin":
          return "macOS";
        case "win32":
          return "Windows";
        default:
          return String(platform);
      }
    }

    function formatHealthMeta(item) {
      const h = item.health;
      if (!h || h.status === "unknown") {
        return `127.0.0.1:${item.port} · 未探测`;
      }
      if (h.status === "online") {
        const parts = ["在线"];
        if (h.label && h.label !== item.name) parts.push(h.label);
        if (h.hostname) parts.push(h.hostname);
        if (h.platform) parts.push(formatPlatform(h.platform));
        if (parts.length === 1) parts.push(`127.0.0.1:${item.port}`);
        return parts.join(" · ");
      }
      return `127.0.0.1:${item.port} · 离线`;
    }

    async function refreshAllHealth({ silent = false } = {}) {
      if (state.probing) return;
      state.probing = true;
      if (!silent) renderHud();
      try {
        await relay.probeAllBackends();
      } finally {
        state.probing = false;
        renderHud();
      }
    }

    function resetForm() {
      state.editingPort = null;
      state.formPort = "";
      state.formName = "";
      state.errorText = "";
    }

    function toggleBackendsPanel() {
      if (isPanelOpen(PANEL_ID)) {
        closePanel(PANEL_ID);
      } else {
        state.errorText = "";
        openPanel(PANEL_ID);
        refreshAllHealth({ silent: false });
      }
    }

    function submitForm() {
      state.errorText = "";
      const res = relay.upsertBackend({
        port: state.formPort,
        name: state.formName,
        originalPort: state.editingPort,
      });
      if (!res.ok) {
        if (res.error === "invalid_port") {
          state.errorText = "请输入 1–65535 之间的有效端口号";
        } else if (res.error === "duplicate_port") {
          state.errorText = `端口 ${state.formPort.trim()} 已在列表中`;
        } else {
          state.errorText = `保存失败：${res.error || "unknown"}`;
        }
        renderHud();
        return res;
      }
      const wasEdit = state.editingPort !== null;
      resetForm();
      renderHud();
      showToast(wasEdit ? `已更新后端 :${res.port}` : `已添加后端 :${res.port}`, 2000);
      relay.probeBackendHealth(res.port);
      return res;
    }

    function renderBackendsPanel({ route }) {
      const snapshot = relay.getBackendsState();
      const active = relay.getActiveBackend();
      const convLabel = route?.conversationId
        ? snapshot.boundPort
          ? `当前会话已独立绑定 :${snapshot.boundPort}`
          : `当前会话跟随全局默认 :${snapshot.defaultPort}`
        : snapshot.draftPort
          ? `新会话已暂选 :${snapshot.draftPort}（首轮发送后自动绑定）`
          : `新会话跟随全局默认 :${snapshot.defaultPort}`;

      const hasExplicitBinding = Boolean(
        route?.conversationId ? snapshot.boundPort : snapshot.draftPort,
      );

      const header = domEl(
        "div",
        { className: "gw-head" },
        domEl("span", {}, "Relay 后端"),
        domEl(
          "div",
          { className: "gw-backend-head-actions" },
          domEl(
            "button",
            {
              type: "button",
              className: "gw-btn",
              disabled: state.probing,
              onClick: () => refreshAllHealth(),
            },
            state.probing ? "探测中…" : "探测状态",
          ),
          domEl(
            "button",
            {
              type: "button",
              className: "gw-close",
              "aria-label": "关闭",
              onClick: () => closePanel(PANEL_ID),
            },
            "×",
          ),
        ),
      );

      const bindingBar = domEl(
        "div",
        { className: "gw-backend-binding" },
        domEl("span", {}, convLabel),
        hasExplicitBinding
          ? domEl(
              "button",
              {
                type: "button",
                className: "gw-patch-link-btn",
                onClick: () => {
                  relay.clearCurrentConversationBinding();
                  showToast(`已恢复跟随默认后端 :${relay.getActivePort()}`, 2000);
                },
              },
              "恢复跟随默认",
            )
          : null,
      );

      const listRows = snapshot.items.map((item) => {
        const status = item.health?.status || "unknown";
        const dotCls =
          status === "online"
            ? "gw-backend-dot gw-backend-online"
            : status === "offline"
              ? "gw-backend-dot gw-backend-offline"
              : "gw-backend-dot gw-backend-unknown";

        const titleText = item.displayName ? `${item.displayName} (:${item.port})` : `:${item.port}`;

        const badges = [];
        if (item.isActive) {
          badges.push(domEl("span", { className: "gw-backend-badge gw-backend-badge-active" }, "当前"));
        }
        if (item.isDefault) {
          badges.push(domEl("span", { className: "gw-backend-badge" }, "默认"));
        }

        return domEl(
          "div",
          {
            className: `gw-backend-item${item.isActive ? " gw-backend-active" : ""}`,
            "data-port": String(item.port),
          },
          domEl(
            "div",
            { className: "gw-backend-item-top" },
            domEl(
              "div",
              { className: "gw-backend-item-title" },
              domEl("span", { className: dotCls, "aria-hidden": "true" }),
              domEl("span", { className: "gw-backend-name" }, titleText),
              ...badges,
            ),
            domEl(
              "div",
              { className: "gw-backend-item-actions" },
              domEl(
                "button",
                {
                  type: "button",
                  className: `gw-btn${item.isActive ? "" : " gw-btn-primary"}`,
                  disabled: item.isActive,
                  onClick: () => {
                    const res = relay.selectBackendForCurrentConversation(item.port);
                    if (res.ok) {
                      showToast(`当前会话已切换至 ${item.shortLabel}`, 2000);
                    }
                  },
                },
                item.isActive ? "已选" : "切换",
              ),
              !item.isDefault
                ? domEl(
                    "button",
                    {
                      type: "button",
                      className: "gw-btn",
                      onClick: () => {
                        const res = relay.setDefaultBackend(item.port);
                        if (res.ok) {
                          showToast(`已将 ${item.shortLabel} 设为全局默认`, 2000);
                        }
                      },
                    },
                    "设默认",
                  )
                : null,
              domEl(
                "button",
                {
                  type: "button",
                  className: "gw-btn",
                  onClick: () => {
                    state.editingPort = item.port;
                    state.formPort = String(item.port);
                    state.formName = item.name || "";
                    state.errorText = "";
                    renderHud();
                  },
                },
                "编辑",
              ),
              domEl(
                "button",
                {
                  type: "button",
                  className: "gw-patch-del",
                  disabled: snapshot.items.length <= 1,
                  title: snapshot.items.length <= 1 ? "至少保留一个后端" : `删除后端 :${item.port}`,
                  "aria-label": `删除后端 :${item.port}`,
                  onClick: () => {
                    const res = relay.removeBackend(item.port);
                    if (!res.ok) {
                      state.errorText =
                        res.error === "last_backend" ? "至少保留一个后端" : `删除失败：${res.error}`;
                      renderHud();
                      return;
                    }
                    if (state.editingPort === item.port) resetForm();
                    showToast(`已移除后端 :${item.port}`, 2000);
                  },
                },
                "×",
              ),
            ),
          ),
          domEl("div", { className: "gw-backend-item-meta" }, formatHealthMeta(item)),
        );
      });

      const formRow = domEl(
        "div",
        { className: "gw-backend-form" },
        domEl("input", {
          type: "text",
          className: "gw-pack-input gw-backend-port-input",
          placeholder: "端口 (如 8711)",
          value: state.formPort,
          onInput: (ev) => {
            state.formPort = ev.target.value;
          },
          onKeyDown: (ev) => {
            if (ev.key === "Enter") {
              ev.preventDefault();
              submitForm();
            }
          },
        }),
        domEl("input", {
          type: "text",
          className: "gw-pack-input gw-backend-name-input",
          placeholder: "别名 (可选，如 云主机)",
          value: state.formName,
          onInput: (ev) => {
            state.formName = ev.target.value;
          },
          onKeyDown: (ev) => {
            if (ev.key === "Enter") {
              ev.preventDefault();
              submitForm();
            }
          },
        }),
        domEl(
          "button",
          {
            type: "button",
            className: "gw-btn gw-btn-primary",
            onClick: () => submitForm(),
          },
          state.editingPort !== null ? "保存" : "添加",
        ),
        state.editingPort !== null
          ? domEl(
              "button",
              {
                type: "button",
                className: "gw-btn",
                onClick: () => {
                  resetForm();
                  renderHud();
                },
              },
              "取消",
            )
          : null,
      );

      return domEl(
        "div",
        { className: "gw-card gw-backend-card", "data-active-port": String(active.port) },
        header,
        bindingBar,
        domEl("div", { className: "gw-backend-list" }, ...listRows),
        formRow,
        state.errorText ? domEl("div", { className: "gw-pack-error" }, state.errorText) : null,
      );
    }

    ctx.onBackendChange?.(() => {
      if (state.editingPort !== null) {
        const exists = relay.getBackendsState().items.some((i) => i.port === state.editingPort);
        if (!exists) resetForm();
      }
    });

    registerPanel(PANEL_ID, renderBackendsPanel, {
      onClose: () => {
        resetForm();
      },
    });

    registerDockItem({
      id: "backends-switch",
      order: 5,
      type: "button",
      getStatusText: () => `后端:${relay.getActiveBackend().shortLabel}`,
      render: ({ busy }) => {
        const active = relay.getActiveBackend();
        const status = active.health?.status || "unknown";
        const dotCls =
          status === "online"
            ? "gw-backend-dot gw-backend-online"
            : status === "offline"
              ? "gw-backend-dot gw-backend-offline"
              : "gw-backend-dot gw-backend-unknown";
        const modeText = active.isBoundToConversation ? "当前会话独立绑定" : "全局默认";
        return domEl(
          "button",
          {
            type: "button",
            className: "gw-dock-btn gw-backend-dock",
            disabled: busy,
            title: `Relay 后端：127.0.0.1:${active.port}（${modeText}），点击切换或管理多后端`,
            onClick: toggleBackendsPanel,
          },
          domEl("span", { className: dotCls, "aria-hidden": "true" }),
          domEl("span", {}, active.shortLabel),
        );
      },
    });

    return {
      init() {
        relay.probeBackendHealth(relay.getActivePort());
      },
      testHooks: {
        toggleBackendsPanel,
        refreshAllBackendHealth: refreshAllHealth,
        submitBackendForm: submitForm,
      },
    };
  },
};
