import { APP, BODY, COPY, RESPONSE, RESPONSE_ERROR, STOP } from "./dom.mjs";
import { renderHud } from "./hud.mjs";
import { markdownOf } from "./markdown.mjs";
import { deliverReply, getActivePort } from "./relay.mjs";

const SETTLE_MS = 800;
const BACKGROUND_SETTLE_MS = 2000;

let active = null;
let timer = null;
let lastRoutePath = "";
let started = false;
const sent = new Set();
const cancelledTurns = new Set();

const mutationHandlers = new Set();
const routeChangeHandlers = new Set();
const beforeReplySendHooks = [];
const replyCompleteHooks = [];

export function onDomMutation(fn) {
  if (typeof fn !== "function") return () => {};
  mutationHandlers.add(fn);
  return () => mutationHandlers.delete(fn);
}

export function onRouteChange(fn) {
  if (typeof fn !== "function") return () => {};
  routeChangeHandlers.add(fn);
  return () => routeChangeHandlers.delete(fn);
}

export function onBeforeReplySend(fn) {
  if (typeof fn !== "function") return () => {};
  beforeReplySendHooks.push(fn);
  return () => {
    const idx = beforeReplySendHooks.indexOf(fn);
    if (idx >= 0) beforeReplySendHooks.splice(idx, 1);
  };
}

export function onReplyComplete(fn) {
  if (typeof fn !== "function") return () => {};
  replyCompleteHooks.push(fn);
  return () => {
    const idx = replyCompleteHooks.indexOf(fn);
    if (idx >= 0) replyCompleteHooks.splice(idx, 1);
  };
}

function notifyRouteChange(pathname) {
  for (const fn of routeChangeHandlers) {
    try {
      fn(pathname);
    } catch (err) {
      console.warn("[gemini-watch] route change handler error", err);
    }
  }
}

export function schedule(delay = 100) {
  if (timer !== null) return;
  timer = setTimeout(() => {
    timer = null;
    scan();
  }, delay);
}

async function dispatchReplyPipeline(payload) {
  const targetPort = getActivePort();
  for (const hook of beforeReplySendHooks) {
    try {
      await hook(payload);
    } catch (err) {
      console.warn("[gemini-watch] beforeReplySend error", err);
    }
  }

  const tasks = [];
  if (payload.skipDeliver !== true) {
    tasks.push(
      deliverReply(payload, targetPort).catch((error) => {
        console.warn("[gemini-watch]", error?.message ?? error);
      }),
    );
  }
  tasks.push(
    (async () => {
      for (const hook of replyCompleteHooks) {
        try {
          await hook(payload);
        } catch (err) {
          console.warn("[gemini-watch] onReplyComplete error", err);
        }
      }
    })(),
  );
  await Promise.allSettled(tasks);
}

export function scan() {
  if (location.pathname !== lastRoutePath) {
    lastRoutePath = location.pathname;
    notifyRouteChange(lastRoutePath);
    renderHud();
  }
  const route = APP.exec(location.pathname);
  if (!route) {
    active = null;
    return;
  }
  const conversationId = route[1] ?? "";
  const generating = [...document.querySelectorAll(STOP)].some(
    (button) => button.getClientRects().length,
  );
  const response = [...document.querySelectorAll(RESPONSE)].findLast(
    (node) => node.getClientRects().length,
  );
  const body = response?.querySelector(BODY);
  if (!body) return;

  const turnId = body.id.replace(/^model-response-message-content/, "");
  if (!turnId || sent.has(turnId)) return;
  if (
    active &&
    (active.turnId !== turnId ||
      (conversationId && active.conversationId && conversationId !== active.conversationId))
  ) {
    active = null;
  }

  // 只处理观察到开始生成的轮次。加载历史会话与 SPA 切换都不补发。
  const busy = body.getAttribute("aria-busy");
  if (busy === "true" && generating) {
    active ??= { turnId, conversationId, pathname: location.pathname };
  }
  if (!active || active.cancelled) return;
  if (generating) {
    active.readyAt = 0;
    return;
  }
  const rendered = busy === "false" && !!response.querySelector(COPY);
  const backgroundReady = document.hidden && !response.querySelector(RESPONSE_ERROR);
  if (!rendered && !backgroundReady) return;

  if (conversationId) {
    active.conversationId = conversationId;
    active.pathname = location.pathname;
  }
  const now = performance.now();
  const text = body.textContent;
  if (active.text !== text || !active.readyAt) {
    active.text = text;
    active.readyAt = now;
  }
  const remaining = (rendered ? SETTLE_MS : BACKGROUND_SETTLE_MS) - (now - active.readyAt);
  if (remaining > 0) {
    schedule(remaining);
    return;
  }

  const markdown = markdownOf(body);
  if (!markdown) {
    active = null;
    return;
  }
  const pageVisible = document.visibilityState === "visible";
  const hasFocus = document.hasFocus();
  const url = new URL(active.pathname, location.origin).href;
  const title =
    [...document.querySelectorAll("conversations-list a[href]")]
      .find((link) => link.href === url)
      ?.querySelector(".conversation-title")
      ?.textContent.trim() || document.title;

  const payload = {
    conversationId: active.conversationId || `local:${turnId}`,
    turnId,
    title,
    url,
    markdown,
    pageVisible,
    hasFocus,
    silent: pageVisible && hasFocus,
    meta: {},
  };

  sent.add(turnId);
  active = null;

  dispatchReplyPipeline(payload);
}

export function startObserver() {
  if (started) return;
  started = true;

  document.addEventListener(
    "click",
    (event) => {
      if (!event.target?.closest?.(STOP)) return;
      if (active) {
        active.cancelled = true;
        if (active.turnId) cancelledTurns.add(active.turnId);
      }
      const latestResp = [...document.querySelectorAll(RESPONSE)].findLast(
        (node) => node.getClientRects().length,
      );
      const latestTurnId = latestResp
        ?.querySelector(BODY)
        ?.id?.replace(/^model-response-message-content/, "");
      if (latestTurnId) cancelledTurns.add(latestTurnId);
    },
    true,
  );

  document.addEventListener("visibilitychange", () => schedule());

  window.addEventListener("popstate", () => {
    lastRoutePath = location.pathname;
    notifyRouteChange(lastRoutePath);
    renderHud();
    schedule();
  });

  if (typeof MutationObserver === "function" && document.documentElement) {
    new MutationObserver((records) => {
      if (
        records.some(
          ({ attributeName, target }) =>
            attributeName === "aria-busy" &&
            target?.matches?.(BODY) &&
            target.getAttribute("aria-busy") === "true",
        )
      ) {
        scan();
      } else {
        schedule();
      }
      for (const fn of mutationHandlers) {
        try {
          fn(records);
        } catch (err) {
          console.warn("[gemini-watch] dom mutation handler error", err);
        }
      }
    }).observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["aria-busy", "disabled", "aria-disabled", "class"],
    });
  }
}

export function isTurnCancelled(turnId) {
  return Boolean(turnId && cancelledTurns.has(turnId));
}

export function syncInitialRoute() {
  lastRoutePath = location.pathname;
  notifyRouteChange(lastRoutePath);
}
