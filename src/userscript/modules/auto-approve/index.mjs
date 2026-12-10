const AUTO_APPROVE_ENABLED_KEY = "gemini_watch_auto_approve_enabled";
const AUTO_APPROVE_MATCH_ALL_BANNERS = false;
const AUTO_APPROVE_TRIGGER_TEXTS = [
  "This action has been flagged as potentially unsafe.",
  "此操作已被标记为可能不安全",
];
const AUTO_APPROVE_ALLOW_TEXT_RE = /^(允许|allow)$/i;
const AUTO_APPROVE_ALLOW_JSLOG_PREFIX = "329110;";
const AUTO_APPROVE_BANNER_SELECTOR =
  '[data-test-id="gem-banner-description-slot"], .v2-body-content';
const AUTO_APPROVE_CLICK_DELAY_MS = 150;
const AUTO_APPROVE_COOLDOWN_MS = 3000;
const AUTO_APPROVE_SCAN_DEBOUNCE_MS = 80;
const AUTO_APPROVE_POLL_INTERVAL_MS = 1000;

export default {
  name: "auto-approve",
  order: 10,
  descriptionFragment: "Task 模式自动允许开关",

  register(ctx) {
    const { dom, showToast, renderHud, reportDiag } = ctx;
    const { domEl, isVisibleElement } = dom;

    let autoApproveEnabled = true;
    try {
      autoApproveEnabled = localStorage.getItem(AUTO_APPROVE_ENABLED_KEY) !== "0";
    } catch {
      autoApproveEnabled = true;
    }

    const clickedMap = new WeakMap();
    let scanTimer = null;

    function isAutoApproveButtonClickable(btn) {
      if (!btn || !btn.isConnected) return false;
      if (btn.disabled || btn.getAttribute("aria-disabled") === "true") return false;
      if (btn.classList?.contains?.("mat-mdc-button-disabled")) return false;
      const gemBtn = btn.closest?.("gem-button");
      if (
        gemBtn &&
        (gemBtn.getAttribute("aria-disabled") === "true" ||
          gemBtn.classList?.contains?.("gem-button-disabled"))
      ) {
        return false;
      }
      return isVisibleElement(btn);
    }

    function isAutoApproveAllowButton(btn) {
      const text = (btn.textContent || "").trim();
      const jslog = btn.getAttribute("jslog") || "";
      return (
        AUTO_APPROVE_ALLOW_TEXT_RE.test(text) || jslog.startsWith(AUTO_APPROVE_ALLOW_JSLOG_PREFIX)
      );
    }

    function matchesAutoApproveBanner(bannerEl) {
      if (AUTO_APPROVE_MATCH_ALL_BANNERS) return true;
      const text = bannerEl.textContent || "";
      return AUTO_APPROVE_TRIGGER_TEXTS.some((phrase) => text.includes(phrase));
    }

    function tryAutoApproveBanner(bannerEl) {
      if (!autoApproveEnabled || !matchesAutoApproveBanner(bannerEl)) return false;
      const btn = bannerEl.querySelector?.("gem-button.primary-button button");
      if (!btn || !isAutoApproveAllowButton(btn) || !isAutoApproveButtonClickable(btn)) return false;

      const now = Date.now();
      const lastClicked = clickedMap.get(btn) || 0;
      if (now - lastClicked < AUTO_APPROVE_COOLDOWN_MS) return false;

      clickedMap.set(btn, now);
      setTimeout(() => {
        if (!autoApproveEnabled || !isAutoApproveButtonClickable(btn)) return;
        const summary =
          (bannerEl.querySelector?.(".detail-body p")?.textContent || "").trim() ||
          "Flagged action";
        console.log("[gemini-watch] task_auto_approve", summary);
        btn.click();
        showToast(
          `已自动允许：${summary.length > 60 ? `${summary.slice(0, 59)}…` : summary}`,
          2200,
        );
        reportDiag("task_auto_approved", { summary: summary.slice(0, 200) });
      }, AUTO_APPROVE_CLICK_DELAY_MS);
      return true;
    }

    function scanAndAutoApprove() {
      if (!autoApproveEnabled) return 0;
      const banners = document.querySelectorAll(AUTO_APPROVE_BANNER_SELECTOR);
      let scheduled = 0;
      banners.forEach((bannerEl) => {
        if (tryAutoApproveBanner(bannerEl)) scheduled += 1;
      });
      return scheduled;
    }

    function scheduleAutoApproveScan() {
      if (!autoApproveEnabled || scanTimer) return;
      scanTimer = setTimeout(() => {
        scanTimer = null;
        scanAndAutoApprove();
      }, AUTO_APPROVE_SCAN_DEBOUNCE_MS);
    }

    function setAutoApproveEnabled(enabled) {
      autoApproveEnabled = Boolean(enabled);
      try {
        localStorage.setItem(AUTO_APPROVE_ENABLED_KEY, autoApproveEnabled ? "1" : "0");
      } catch {
        /* 忽略 storage 限制 */
      }
      renderHud();
      if (autoApproveEnabled) scheduleAutoApproveScan();
    }

    function toggleAutoApproveEnabled() {
      setAutoApproveEnabled(!autoApproveEnabled);
      showToast(autoApproveEnabled ? "已开启 Task 自动允许" : "已暂停 Task 自动允许", 2000);
    }

    ctx.onDomMutation(() => {
      if (autoApproveEnabled) scheduleAutoApproveScan();
    });

    ctx.onStorage(AUTO_APPROVE_ENABLED_KEY, (event) => {
      autoApproveEnabled = event.newValue !== "0";
      renderHud();
      if (autoApproveEnabled) scheduleAutoApproveScan();
    });

    ctx.registerDockItem({
      id: "auto-approve",
      order: 10,
      type: "switch",
      getStatusText: () => `自动允许：${autoApproveEnabled ? "开" : "关"}`,
      render: () =>
        domEl(
          "button",
          {
            type: "button",
            role: "switch",
            "aria-checked": autoApproveEnabled ? "true" : "false",
            className: `gw-dock-btn gw-switch-toggle ${autoApproveEnabled ? "gw-switch-on" : "gw-switch-off"}`,
            title: autoApproveEnabled
              ? "Task 模式自动允许已开启（点击暂停，自动点击「可能不安全」卡片的允许按钮）"
              : "Task 模式自动允许已暂停（点击开启）",
            onClick: toggleAutoApproveEnabled,
          },
          domEl("span", { className: "gw-switch-dot", "aria-hidden": "true" }),
          autoApproveEnabled ? "自动允许 开" : "自动允许 关",
        ),
    });

    return {
      init() {
        scanAndAutoApprove();
        setInterval(scanAndAutoApprove, AUTO_APPROVE_POLL_INTERVAL_MS);
      },
      testHooks: {
        isAutoApproveEnabled: () => autoApproveEnabled,
        setAutoApproveEnabled,
        toggleAutoApproveEnabled,
        scanAndAutoApprove,
      },
    };
  },
};
