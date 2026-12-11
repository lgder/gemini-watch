export const APP = /^\/(?:u\/\d+\/)?app(?:\/([\w-]+))?\/?$/;
export const RESPONSE = "chat-window model-response";
export const USER_QUERY = "chat-window user-query";
export const RESPONSE_ERROR = '[role="alert"], response-error, message-error';
export const BODY = "model-response-content message-content .markdown-main-panel[id][aria-busy]";
export const COPY =
  'message-actions copy-button button:not([disabled]):not([aria-disabled="true"])';
export const STOP = 'button[aria-label="Stop response"], button[aria-label^="停止"]';
export const COMPOSER = 'rich-textarea .ql-editor[role="textbox"], div.ql-editor[role="textbox"]';
export const SEND = ".send-button button, button.send-button";
export const MODE_SWITCH = 'button[data-test-id="bard-mode-menu-button"], button.input-area-switch';
export const MODE_MENU = 'gem-menu[data-test-id="gem-mode-menu"]';
export const THINKING_LEVEL_TRIGGER = 'gem-menu-item[value="thinking_level"]';
export const THINKING_LEVEL_OPTION = 'gem-menu-item[role="menuitemradio"]';
export const SKIP =
  'button, [role="button"], [hidden], [aria-hidden="true"], source-inline-chip, source-footnote, .code-block-decoration';

export const HUD_ID = "gemini-watch-hud";
export const HUD_STYLE_ID = "gemini-watch-hud-style";

export const ATTACHMENT_PREVIEW = [
  "uploader-file-preview",
  "file-preview-chip",
  ".file-preview",
  ".attachment-chip",
  '[data-test-id*="file-preview"]',
  '[data-test-id*="attachment"]',
].join(", ");

export const FILE_PREVIEW_SELECTOR = [
  "uploader-file-preview",
  '[data-test-id*="file-preview"]',
  ".file-preview",
  ".file-chip",
  "file-preview-container",
  "xap-file-preview",
].join(", ");

export const TASK_MODE_LABEL_RE = /^(?:任务|任务模式|Task|Tasks|Task mode)$/i;

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function hashText(text) {
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 31 + text.charCodeAt(index)) | 0;
  }
  return (hash >>> 0).toString(16);
}

export function normalizeWs(text) {
  return String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

export function formatBytesCompact(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1).replace(/\.0$/, "")} KiB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}

export function formatRelativeTime(mtimeMs, nowMs = Date.now()) {
  const ts = Number(mtimeMs);
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay} 天前`;
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function currentRouteInfo() {
  const match = APP.exec(location.pathname);
  return {
    inApp: !!match,
    conversationId: match?.[1] ?? "",
  };
}

export function appRootPath() {
  const m = /^(\/u\/\d+)?\/app/.exec(location.pathname);
  return `${m?.[1] ?? ""}/app`;
}

export function isDarkPage() {
  try {
    for (const target of [document.body, document.documentElement]) {
      if (!target) continue;
      const bg = getComputedStyle(target).backgroundColor;
      const m = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/.exec(bg || "");
      if (!m) continue;
      if (m[4] !== undefined && Number(m[4]) === 0) continue;
      const lum = 0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3]);
      return lum < 128;
    }
  } catch {
    /* 忽略样式读取失败 */
  }
  return (
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-color-scheme: dark)")?.matches === true
  );
}

export function isVisibleElement(el) {
  if (!el || !el.isConnected || el.getClientRects().length === 0) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

export function isElementDisabled(el) {
  return Boolean(el && (el.disabled || el.getAttribute("aria-disabled") === "true"));
}

export function isMenuItemChecked(item) {
  if (!item) return false;
  if (item.getAttribute("aria-checked") === "true") return true;
  return /(?:^|\s)selected(?:\s|$)/.test(String(item.className ?? ""));
}

export function isActiveToggleElement(el) {
  if (!el) return false;
  if (el.getAttribute("aria-selected") === "true") return true;
  if (el.getAttribute("aria-pressed") === "true") return true;
  if (el.getAttribute("aria-checked") === "true") return true;
  return /(?:^|\s)(?:selected|active|is-active|mat-mdc-tab-active)(?:\s|$)/i.test(
    String(el.className ?? ""),
  );
}

export function elementPrimaryLabel(el) {
  if (!el) return "";
  const aria = (el.getAttribute("aria-label") || "").trim();
  const labelEl = el.querySelector?.(".label, .mdc-tab__text-label, span");
  const inner = (labelEl?.textContent || el.textContent || "").trim().split(/\r?\n/)[0].trim();
  return inner || aria;
}

export function isInsideHudOrSidebar(el) {
  if (!el) return true;
  let cur = el;
  while (cur) {
    if (cur.id === HUD_ID) return true;
    const tag = cur.localName || "";
    if (
      tag === "conversations-list" ||
      tag === "side-navigation-content" ||
      tag === "bard-sidenav"
    ) {
      return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

export function waitUntil(predicate, timeoutMs = 1500) {
  return new Promise((resolve) => {
    try {
      if (predicate()) {
        resolve(true);
        return;
      }
    } catch {
      /* 等待期间忽略过渡态读取异常 */
    }
    let settled = false;
    let observer = null;
    let pollId = null;
    let timerId = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (pollId !== null) clearTimeout(pollId);
      if (timerId !== null) clearTimeout(timerId);
      try {
        observer?.disconnect?.();
      } catch {
        /* 忽略观察器清理异常 */
      }
      resolve(Boolean(ok));
    };
    const check = () => {
      try {
        if (predicate()) finish(true);
      } catch {
        /* 等待期间忽略过渡态读取异常 */
      }
    };
    if (typeof MutationObserver === "function" && document.documentElement) {
      observer = new MutationObserver(check);
      observer.observe(document.documentElement, {
        subtree: true,
        childList: true,
        attributes: true,
      });
    }
    const poll = () => {
      if (settled) return;
      check();
      if (!settled) pollId = setTimeout(poll, 16);
    };
    pollId = setTimeout(poll, 16);
    timerId = setTimeout(() => {
      let ok = false;
      try {
        ok = Boolean(predicate());
      } catch {
        ok = false;
      }
      finish(ok);
    }, timeoutMs);
  });
}

export function domEl(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "className") node.className = v;
    else if (k === "disabled") node.disabled = true;
    else if (k.startsWith("on") && typeof v === "function") {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else {
      node.setAttribute(k, String(v));
    }
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

export function svgEl(tag, attrs = {}, ...children) {
  const node =
    typeof document.createElementNS === "function"
      ? document.createElementNS("http://www.w3.org/2000/svg", tag)
      : document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    node.setAttribute(k, String(v));
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    node.appendChild(child);
  }
  return node;
}

export async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 退回 execCommand */
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.left = "-9999px";
    area.style.top = "0";
    (document.body || document.documentElement).appendChild(area);
    area.select();
    const ok = document.execCommand?.("copy") === true;
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export function findModeSwitchButton() {
  return [...document.querySelectorAll(MODE_SWITCH)].find(isVisibleElement) ?? null;
}

export function findModeMenu(switchBtn) {
  const ctrlId = switchBtn?.getAttribute("aria-controls");
  if (ctrlId) {
    const controlled = document.getElementById(ctrlId);
    if (controlled) return controlled;
  }
  return document.querySelector(MODE_MENU);
}

export function isModeMenuOpen(switchBtn, menu = findModeMenu(switchBtn)) {
  return Boolean(
    switchBtn &&
    menu &&
    switchBtn.getAttribute("aria-expanded") === "true" &&
    menu.getAttribute("data-visible") !== "false",
  );
}

export function isModeMenuClosed(switchBtn) {
  if (!switchBtn) return true;
  const expanded = switchBtn.getAttribute("aria-expanded") === "true";
  const menu = findModeMenu(switchBtn);
  const menuOpen = Boolean(menu && menu.getAttribute("data-visible") !== "false");
  return !expanded && !menuOpen;
}

export function isPeriodicStubOpen(switchBtn) {
  return Boolean(
    switchBtn &&
    switchBtn.getAttribute("aria-expanded") === "true" &&
    !findModeMenu(switchBtn) &&
    document.querySelector(".popover-menu.periodic-compact"),
  );
}

export function thinkingOptionLabel(item) {
  const labelEl = item?.querySelector(".label");
  const raw = (labelEl?.textContent || item?.textContent || "").trim();
  return raw.split(/\r?\n/)[0].trim();
}

export function thinkingOptionSublabel(item) {
  return (item?.querySelector(".sublabel")?.textContent || "").trim();
}

export async function openModeMenuSafely(switchBtn) {
  const initialMenu = findModeMenu(switchBtn);
  const wasOpen = Boolean(
    switchBtn.getAttribute("aria-expanded") === "true" &&
    initialMenu &&
    initialMenu.getAttribute("data-visible") !== "false",
  );
  const closeIfWeOpened = async () => {
    if (!wasOpen && !isModeMenuClosed(switchBtn)) {
      if (switchBtn.getAttribute("aria-expanded") === "true") {
        switchBtn.click();
      }
      await waitUntil(() => isModeMenuClosed(switchBtn), 800);
    }
  };
  if (wasOpen) return { opened: true, wasOpen, closeIfWeOpened };
  if (switchBtn.getAttribute("aria-expanded") === "true") {
    switchBtn.click();
    await waitUntil(() => isModeMenuClosed(switchBtn), 600);
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    switchBtn.click();
    await waitUntil(() => isModeMenuOpen(switchBtn) || isPeriodicStubOpen(switchBtn), 1200);
    if (isModeMenuOpen(switchBtn)) {
      return { opened: true, wasOpen, closeIfWeOpened };
    }
    if (isPeriodicStubOpen(switchBtn)) {
      await waitUntil(() => isModeMenuOpen(switchBtn), 80);
      if (isModeMenuOpen(switchBtn)) {
        return { opened: true, wasOpen, closeIfWeOpened };
      }
      if (switchBtn.getAttribute("aria-expanded") === "true") {
        switchBtn.click();
        await waitUntil(() => isModeMenuClosed(switchBtn), 600);
      }
    }
  }
  await closeIfWeOpened();
  return { opened: false, wasOpen, closeIfWeOpened };
}

let modeMenuQueue = Promise.resolve();

/**
 * 共享模式菜单串行队列：供 repo-pack（切任务模式）与 thinking-level（切推理等级）共享，防止菜单竞态。
 */
export function enqueueModeMenuTask(fn) {
  const run = () => Promise.resolve().then(fn);
  const next = modeMenuQueue.then(run, run);
  modeMenuQueue = next.catch(() => {});
  return next;
}

export function waitModeMenuIdle() {
  return modeMenuQueue;
}
