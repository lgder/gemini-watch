const DESKTOP_WAKE_ENABLED_KEY = "gemini_watch_desktop_wake_enabled";
const WAKE_DEDUP_MS = 2500;
const PENDING_SUBMIT_WINDOW_MS = 12000;
const ROUTE_POLL_INTERVAL_MS = 250;

export default {
  name: "desktop-wake",
  order: 45,
  descriptionFragment: "桌面端连接器自动唤醒",

  register(ctx) {
    const { dom, relay, showToast, renderHud, reportDiag } = ctx;
    const { currentRouteInfo, domEl } = dom;

    let wakeEnabled = true;
    try {
      wakeEnabled = localStorage.getItem(DESKTOP_WAKE_ENABLED_KEY) !== "0";
    } catch {
      wakeEnabled = true;
    }

    let pendingSubmitUntil = 0;
    let lastWokenKey = "";
    let lastWokenAt = 0;
    let lastSeenConvId = "";
    let routePollTimer = null;

    async function sendWake(conversationId, { manual = false } = {}) {
      const id = String(conversationId || "").trim();
      if (!id) {
        if (manual) showToast("当前页面没有会话 ID（请先进入具体会话）", 2400);
        return false;
      }
      const key = id.startsWith("c_") ? id : `c_${id}`;
      const now = Date.now();
      if (!manual && key === lastWokenKey && now - lastWokenAt < WAKE_DEDUP_MS) {
        return false;
      }
      lastWokenKey = key;
      lastWokenAt = now;

      try {
        const res = await relay.relayPost("/api/desktop-wake", { key, ttl_sec: 300 }, 4000);
        if (res?.ok) {
          const dev = res.device_name || "desktop";
          if (manual) {
            showToast(`已唤醒本地连接器 (${dev}): ${key}`, 2200);
          }
          reportDiag("desktop_wake_ok", { key, device: dev, manual });
          return true;
        }
        if (manual) {
          showToast(`唤醒失败：${res?.error || `HTTP ${res?.status ?? "?"}`}`, 3000);
        }
        reportDiag("desktop_wake_err", {
          key,
          error: res?.error || res?.detail || "unknown",
          manual,
        });
      } catch (err) {
        if (manual) {
          showToast(`唤醒异常：${err?.message || err}`, 3000);
        }
      }
      return false;
    }

    function markSubmitActivity() {
      if (!wakeEnabled) return;
      pendingSubmitUntil = Date.now() + PENDING_SUBMIT_WINDOW_MS;
      const { conversationId } = currentRouteInfo();
      if (conversationId) {
        void sendWake(conversationId);
      }
      ensureRoutePoll();
    }

    function ensureRoutePoll() {
      if (routePollTimer) return;
      routePollTimer = setInterval(() => {
        const now = Date.now();
        const { conversationId } = currentRouteInfo();
        if (conversationId && conversationId !== lastSeenConvId) {
          lastSeenConvId = conversationId;
          if (wakeEnabled && now <= pendingSubmitUntil) {
            pendingSubmitUntil = 0;
            void sendWake(conversationId);
          }
        }
        if (now > pendingSubmitUntil) {
          clearInterval(routePollTimer);
          routePollTimer = null;
        }
      }, ROUTE_POLL_INTERVAL_MS);
    }

    function isSendButton(target) {
      const btn = target?.closest?.("button");
      if (!btn) return false;
      const label = `${btn.getAttribute("aria-label") || ""} ${btn.textContent || ""}`.trim();
      return /(?:send|submit|发送|提交)/i.test(label) || btn.classList?.contains?.("send-button");
    }

    function onDocumentClick(event) {
      if (!wakeEnabled) return;
      if (isSendButton(event.target)) {
        markSubmitActivity();
      }
    }

    function onDocumentKeyDown(event) {
      if (!wakeEnabled) return;
      if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
      const target = event.target;
      const inComposer =
        target?.isContentEditable ||
        target?.tagName === "TEXTAREA" ||
        Boolean(target?.closest?.("rich-textarea, [contenteditable='true']"));
      if (inComposer) {
        markSubmitActivity();
      }
    }

    function setWakeEnabled(enabled) {
      wakeEnabled = Boolean(enabled);
      try {
        localStorage.setItem(DESKTOP_WAKE_ENABLED_KEY, wakeEnabled ? "1" : "0");
      } catch {
        /* 忽略 storage 限制 */
      }
      renderHud();
    }

    function toggleWakeEnabled() {
      setWakeEnabled(!wakeEnabled);
      showToast(wakeEnabled ? "已开启桌面连接器自动唤醒" : "已暂停桌面连接器自动唤醒", 2000);
    }

    ctx.onStorage(DESKTOP_WAKE_ENABLED_KEY, (event) => {
      wakeEnabled = event.newValue !== "0";
      renderHud();
    });

    ctx.registerDockItem({
      id: "desktop-wake",
      order: 45,
      type: "switch",
      getStatusText: () => `桌面唤醒：${wakeEnabled ? "开" : "关"}`,
      render: () =>
        domEl(
          "button",
          {
            type: "button",
            role: "switch",
            "aria-checked": wakeEnabled ? "true" : "false",
            className: `gw-dock-btn gw-switch-toggle ${wakeEnabled ? "gw-switch-on" : "gw-switch-off"}`,
            title: wakeEnabled
              ? "桌面连接器自动唤醒已开启（左键切换开关，右键立即唤醒当前会话）"
              : "桌面连接器自动唤醒已暂停（左键开启，右键立即唤醒当前会话）",
            onClick: toggleWakeEnabled,
            onContextMenu: (e) => {
              e.preventDefault();
              const { conversationId } = currentRouteInfo();
              void sendWake(conversationId, { manual: true });
            },
          },
          domEl("span", { className: "gw-switch-dot", "aria-hidden": "true" }),
          wakeEnabled ? "桌面唤醒 开" : "桌面唤醒 关",
        ),
    });

    return {
      init() {
        lastSeenConvId = currentRouteInfo().conversationId || "";
        document.addEventListener("click", onDocumentClick, true);
        document.addEventListener("keydown", onDocumentKeyDown, true);
      },
      testHooks: {
        isWakeEnabled: () => wakeEnabled,
        setWakeEnabled,
        sendWake,
      },
    };
  },
};
