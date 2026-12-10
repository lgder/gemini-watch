export default {
  name: "thinking-level",
  order: 60,
  descriptionFragment: "Alt+, / Alt+. 推理等级切换",

  register(ctx) {
    const { dom, showToast } = ctx;
    const {
      THINKING_LEVEL_OPTION,
      THINKING_LEVEL_TRIGGER,
      enqueueModeMenuTask,
      findModeMenu,
      findModeSwitchButton,
      isElementDisabled,
      isMenuItemChecked,
      isModeMenuClosed,
      openModeMenuSafely,
      thinkingOptionLabel,
      thinkingOptionSublabel,
      waitModeMenuIdle,
      waitUntil,
    } = dom;

    function findThinkingSubmenu(menu, trigger) {
      const subId = trigger?.getAttribute("aria-controls");
      if (subId) {
        const sub = document.getElementById(subId);
        if (sub) return sub;
      }
      return menu?.querySelector('.submenu-container gem-menu[role="menu"]') ?? null;
    }

    function getThinkingOptions(menu) {
      const trigger = menu?.querySelector(THINKING_LEVEL_TRIGGER) ?? null;
      if (!trigger) {
        return { supported: false, reason: "no_thinking_level", trigger: null, options: [] };
      }
      if (isElementDisabled(trigger)) {
        return { supported: false, reason: "thinking_level_disabled", trigger, options: [] };
      }
      const sub = findThinkingSubmenu(menu, trigger);
      const options = [...(sub?.querySelectorAll(THINKING_LEVEL_OPTION) ?? [])];
      return { supported: true, reason: null, trigger, sub, options };
    }

    function parseThinkingLevelShortcut(event) {
      if (!event || event.defaultPrevented || event.repeat) return 0;
      if (event.isComposing || event.keyCode === 229) return 0;
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return 0;
      if (typeof event.getModifierState === "function" && event.getModifierState("AltGraph")) {
        return 0;
      }
      const { key, code } = event;
      if (key === "," || (code === "Comma" && (!key || key === "≤" || key === "Unidentified"))) {
        return -1;
      }
      if (key === "." || (code === "Period" && (!key || key === "≥" || key === "Unidentified"))) {
        return 1;
      }
      return 0;
    }

    async function stepThinkingLevel(delta) {
      if (delta !== -1 && delta !== 1) return { ok: false, reason: "invalid_delta" };
      const switchBtn = findModeSwitchButton();
      if (!switchBtn) return { ok: false, reason: "no_mode_switch" };
      if (isElementDisabled(switchBtn)) {
        showToast("当前无法切换推理等级（模式选择器不可用）", 2200);
        return { ok: false, reason: "mode_switch_disabled" };
      }

      const prevActive = document.activeElement;
      const restoreFocus = () => {
        if (
          prevActive &&
          prevActive !== document.activeElement &&
          prevActive.isConnected &&
          typeof prevActive.focus === "function"
        ) {
          try {
            prevActive.focus({ preventScroll: true });
          } catch {
            /* 忽略焦点恢复异常 */
          }
        }
      };

      const { opened, closeIfWeOpened } = await openModeMenuSafely(switchBtn);
      if (!opened) {
        restoreFocus();
        showToast("未能打开模式菜单", 2200);
        return { ok: false, reason: "menu_open_timeout" };
      }

      try {
        let info = getThinkingOptions(findModeMenu(switchBtn));
        if (!info.supported) {
          await closeIfWeOpened();
          showToast("当前模式不支持推理等级切换", 2200);
          return { ok: false, reason: info.reason };
        }

        if (info.options.length === 0) {
          info.trigger.click();
          await waitUntil(() => getThinkingOptions(findModeMenu(switchBtn)).options.length > 0, 500);
          info = getThinkingOptions(findModeMenu(switchBtn));
        }
        if (info.options.length === 0) {
          await closeIfWeOpened();
          showToast("未找到推理等级选项", 2200);
          return { ok: false, reason: "no_options" };
        }

        await waitUntil(
          () => getThinkingOptions(findModeMenu(switchBtn)).options.some(isMenuItemChecked),
          250,
        );
        info = getThinkingOptions(findModeMenu(switchBtn));
        const currentIndex = info.options.findIndex(isMenuItemChecked);
        if (currentIndex < 0) {
          await closeIfWeOpened();
          showToast("未识别到当前推理等级", 2200);
          return { ok: false, reason: "unknown_current_level" };
        }

        const nextIndex = currentIndex + delta;
        if (nextIndex < 0) {
          await closeIfWeOpened();
          const label = thinkingOptionLabel(info.options[0]) || "最低";
          showToast(`推理等级已是最低（${label}）`, 2000);
          return { ok: true, changed: false, boundary: "min", level: label, index: 0 };
        }
        if (nextIndex >= info.options.length) {
          await closeIfWeOpened();
          const lastIdx = info.options.length - 1;
          const label = thinkingOptionLabel(info.options[lastIdx]) || "最高";
          showToast(`推理等级已是最高（${label}）`, 2000);
          return { ok: true, changed: false, boundary: "max", level: label, index: lastIdx };
        }

        const target = info.options[nextIndex];
        const targetLabel = thinkingOptionLabel(target);
        const targetSublabel = thinkingOptionSublabel(target);
        if (isElementDisabled(target)) {
          await closeIfWeOpened();
          showToast(`推理等级 ${targetLabel} 当前不可用`, 2400);
          return { ok: false, reason: "option_disabled", level: targetLabel };
        }

        target.click();
        await waitUntil(() => isModeMenuClosed(switchBtn), 1000);
        const verb = delta > 0 ? "提升" : "降低";
        showToast(
          targetSublabel
            ? `推理等级已${verb}为 ${targetLabel}（${targetSublabel}）`
            : `推理等级已${verb}为 ${targetLabel}`,
          2200,
        );
        return {
          ok: true,
          changed: true,
          from: thinkingOptionLabel(info.options[currentIndex]),
          to: targetLabel,
          index: nextIndex,
        };
      } finally {
        restoreFocus();
      }
    }

    function queueThinkingLevelStep(delta) {
      return enqueueModeMenuTask(() =>
        stepThinkingLevel(delta).catch((err) => {
          console.warn("[gemini-watch] thinking_level_switch_failed", err);
          showToast("推理等级切换失败", 2200);
          return { ok: false, reason: "unexpected_error", error: String(err) };
        }),
      );
    }

    function onDocumentKeyDown(event) {
      const delta = parseThinkingLevelShortcut(event);
      if (!delta) return;
      if (!findModeSwitchButton()) return;
      event.preventDefault();
      event.stopPropagation();
      queueThinkingLevelStep(delta);
    }

    document.addEventListener("keydown", onDocumentKeyDown, true);

    return {
      testHooks: {
        parseThinkingLevelShortcut,
        stepThinkingLevel,
        queueThinkingLevelStep,
        waitThinkingLevelIdle: () => waitModeMenuIdle(),
      },
    };
  },
};
