const HANDOFF_STORAGE_KEY = "gemini_watch_pending_handoff";
const HANDOFF_TTL_MS = 30 * 60 * 1000;

export default {
  name: "handoff",
  order: 50,
  descriptionFragment: "会话交接",

  register(ctx) {
    const { dom, composer, relay, showToast, renderHud, withBusy } = ctx;
    const { appRootPath, copyText, currentRouteInfo, domEl, isVisibleElement } = dom;
    const { insertIntoComposer } = composer;

    let handoffCard = null;

    function loadPendingHandoff() {
      try {
        const raw = localStorage.getItem(HANDOFF_STORAGE_KEY);
        if (!raw) return null;
        const item = JSON.parse(raw);
        if (!item?.prompt || Date.now() - Number(item.createdAt || 0) > HANDOFF_TTL_MS) {
          localStorage.removeItem(HANDOFF_STORAGE_KEY);
          return null;
        }
        return item;
      } catch {
        return null;
      }
    }

    function savePendingHandoff(item) {
      try {
        localStorage.setItem(HANDOFF_STORAGE_KEY, JSON.stringify(item));
      } catch {
        /* 忽略 storage 限制 */
      }
    }

    function clearPendingHandoff() {
      try {
        localStorage.removeItem(HANDOFF_STORAGE_KEY);
      } catch {
        /* 忽略 storage 限制 */
      }
    }

    function openNewGeminiChat() {
      const appPath = appRootPath();
      const candidates = [
        ...document.querySelectorAll(`a[href="${appPath}"], a[href$="/app"], button`),
      ];
      const newChatEl = candidates.find((el) => {
        if (!isVisibleElement(el)) return false;
        if (el.localName === "a") {
          const href = el.getAttribute("href") || el.href || "";
          return Boolean(href) && new URL(href, location.origin).pathname === appPath;
        }
        const ariaLabel = (el.getAttribute("aria-label") || "").trim();
        const textLabel = (el.textContent || "").trim();
        const newChatRe = /^(?:New chat|新对话|发起新对话)$/i;
        return newChatRe.test(ariaLabel) || newChatRe.test(textLabel);
      });
      if (newChatEl) {
        newChatEl.click();
        return;
      }
      location.assign(new URL(appPath, location.origin).href);
    }

    async function requestHandoffSummary() {
      const { conversationId } = currentRouteInfo();
      if (!conversationId) return;
      return withBusy(async () => {
        try {
          const res = await relay.relayGet(
            `/api/handoff?conversation_id=${encodeURIComponent(conversationId)}`,
          );
          if (!res.ok) {
            showToast(`生成交接失败：${res.error || `HTTP ${res.status}`}`, 3200);
            return;
          }
          if ((res.exec_total ?? 0) === 0 && (res.reply_total ?? 0) === 0) {
            showToast("当前会话暂无历史记录（需先完成回复或 # run）", 3000);
            return;
          }
          const copied = await copyText(res.prompt);
          savePendingHandoff({
            prompt: res.prompt,
            sourceConversationId: conversationId,
            title: res.title || "",
            execTotal: res.exec_total ?? 0,
            replyTotal: res.reply_total ?? 0,
            createdAt: Date.now(),
          });
          handoffCard = {
            ...res,
            copied,
            expanded: false,
          };
        } catch (error) {
          showToast(`生成交接失败：${error?.message ?? "relay 无响应"}`, 3200);
        }
      });
    }

    async function applyPendingHandoff() {
      const pending = loadPendingHandoff();
      if (!pending) {
        showToast("没有待填入的交接摘要");
        renderHud();
        return;
      }
      const res = await insertIntoComposer(pending.prompt, { append: true, autoSend: false });
      if (res.ok) {
        clearPendingHandoff();
        handoffCard = null;
        showToast("已填入交接摘要，可补充说明后发送");
        renderHud();
      } else {
        const copied = await copyText(pending.prompt);
        showToast(copied ? "未找到输入框，已将交接摘要复制到剪贴板" : `填入失败：${res.error}`);
      }
    }

    function renderHandoffCard(card) {
      if (!card) return null;
      const buttons = [
        domEl(
          "button",
          {
            type: "button",
            className: "gw-btn gw-btn-primary",
            onClick: () => {
              handoffCard = null;
              renderHud();
              openNewGeminiChat();
            },
          },
          "打开新会话",
        ),
        domEl(
          "button",
          {
            type: "button",
            className: "gw-btn",
            onClick: async () => {
              const ok = await copyText(card.prompt);
              if (ok) {
                card.copied = true;
                renderHud();
              } else {
                showToast("剪贴板复制失败，请展开预览手动复制");
              }
            },
          },
          card.copied ? "已复制 ✓" : "复制摘要",
        ),
        domEl(
          "button",
          {
            type: "button",
            className: "gw-btn",
            onClick: async () => {
              const res = await insertIntoComposer(card.prompt, { append: true, autoSend: false });
              if (res.ok) {
                handoffCard = null;
                showToast("已填入当前输入框");
                renderHud();
              } else {
                showToast(`填入失败：${res.error}`);
              }
            },
          },
          "填入当前框",
        ),
        domEl(
          "button",
          {
            type: "button",
            className: "gw-btn",
            onClick: () => {
              card.expanded = !card.expanded;
              renderHud();
            },
          },
          card.expanded ? "收起" : "预览",
        ),
      ];
      const children = [
        domEl(
          "div",
          { className: "gw-head" },
          domEl("span", {}, "会话交接摘要已就绪"),
          domEl(
            "button",
            {
              type: "button",
              className: "gw-close",
              "aria-label": "关闭",
              onClick: () => {
                handoffCard = null;
                renderHud();
              },
            },
            "×",
          ),
        ),
        domEl(
          "div",
          { className: "gw-meta" },
          `执行 ${card.exec_included ?? 0}/${card.exec_total ?? 0} · 回复 ${card.reply_included ?? 0}/${card.reply_total ?? 0} · ${(card.prompt || "").length} 字${card.copied ? "（已复制）" : "（未自动复制，请点「复制摘要」）"}`,
        ),
      ];
      if (card.expanded) {
        children.push(domEl("pre", { className: "gw-pre" }, card.prompt));
      }
      children.push(domEl("div", { className: "gw-actions" }, buttons));
      return domEl("div", { className: "gw-card gw-handoff-card" }, children);
    }

    ctx.registerCardSlot("handoff", () => renderHandoffCard(handoffCard), { order: 20 });

    ctx.registerDockItem({
      id: "handoff-request",
      order: 50,
      type: "button",
      when: (route) => Boolean(route.conversationId),
      render: ({ busy }) =>
        domEl(
          "button",
          {
            type: "button",
            className: "gw-dock-btn",
            disabled: busy,
            title: "汇总本会话执行记录与回复，生成新会话交接摘要",
            onClick: requestHandoffSummary,
          },
          "交接",
        ),
    });

    ctx.registerDockItem({
      id: "handoff-apply",
      order: 55,
      type: "button",
      when: (route) => {
        const pending = loadPendingHandoff();
        return Boolean(pending && pending.sourceConversationId !== route.conversationId);
      },
      render: ({ busy }) => {
        const pending = loadPendingHandoff();
        if (!pending) return null;
        return [
          domEl(
            "button",
            {
              type: "button",
              className: "gw-dock-btn",
              disabled: busy,
              title: `填入来自会话 ${pending.sourceConversationId.slice(0, 10)} 的交接摘要`,
              onClick: applyPendingHandoff,
            },
            "填入交接",
          ),
          domEl(
            "button",
            {
              type: "button",
              className: "gw-close",
              title: "清除待填入的交接摘要",
              "aria-label": "清除待填入的交接摘要",
              onClick: () => {
                clearPendingHandoff();
                renderHud();
              },
            },
            "×",
          ),
        ];
      },
    });

    return {
      testHooks: {
        requestHandoffSummary,
        applyPendingHandoff,
        loadPendingHandoff,
        clearPendingHandoff,
      },
    };
  },
};
