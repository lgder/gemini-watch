import { HUD_ID, HUD_STYLE_ID, currentRouteInfo, domEl, isDarkPage } from "./dom.mjs";
import { onStorage } from "./storage.mjs";

export const DOCK_COLLAPSED_KEY = "gemini_watch_dock_collapsed";

let hudRoot = null;
let hudStyleInjected = false;
let runningStatus = null;
let toastTimer = null;
let toastState = null;
let busyDepth = 0;

let dockCollapsed = false;
try {
  dockCollapsed = localStorage.getItem(DOCK_COLLAPSED_KEY) === "1";
} catch {
  dockCollapsed = false;
}

const dockItems = new Map();
const panels = new Map();
const cardSlots = new Map();
let activePanelId = null;

onStorage(DOCK_COLLAPSED_KEY, (event) => {
  dockCollapsed = event.newValue === "1";
  renderHud();
});

export function isDockCollapsed() {
  return dockCollapsed;
}

export function toggleDockCollapsed() {
  dockCollapsed = !dockCollapsed;
  try {
    localStorage.setItem(DOCK_COLLAPSED_KEY, dockCollapsed ? "1" : "0");
  } catch {
    /* 忽略 storage 限制 */
  }
  renderHud();
}

export function isBusy() {
  return busyDepth > 0;
}

export async function withBusy(fn) {
  if (busyDepth > 0) return { ok: false, error: "busy" };
  busyDepth += 1;
  renderHud();
  try {
    return await fn();
  } finally {
    busyDepth = Math.max(0, busyDepth - 1);
    renderHud();
  }
}

export function setRunningStatus(text) {
  runningStatus = text || null;
  renderHud();
}

export function getRunningStatus() {
  return runningStatus;
}

export function showToast(text, durationMs = 2600) {
  toastState = { text };
  if (toastTimer) clearTimeout(toastTimer);
  if (durationMs > 0) {
    toastTimer = setTimeout(() => {
      toastTimer = null;
      toastState = null;
      renderHud();
    }, durationMs);
  }
  renderHud();
}

export function registerDockItem(item) {
  if (!item || !item.id || typeof item.render !== "function") {
    throw new Error("registerDockItem requires { id, render }");
  }
  dockItems.set(item.id, {
    order: 50,
    type: "button",
    ...item,
  });
}

export function registerPanel(id, renderFn, { onClose } = {}) {
  if (!id || typeof renderFn !== "function") {
    throw new Error("registerPanel requires (id, renderFn)");
  }
  panels.set(id, { id, render: renderFn, onClose: typeof onClose === "function" ? onClose : null });
}

export function isPanelOpen(id) {
  return activePanelId === id;
}

export function getActivePanelId() {
  return activePanelId;
}

export function openPanel(id) {
  if (!panels.has(id)) return false;
  if (activePanelId && activePanelId !== id) {
    const prev = panels.get(activePanelId);
    activePanelId = null;
    prev?.onClose?.();
  }
  activePanelId = id;
  renderHud();
  return true;
}

export function closePanel(id = null) {
  if (!activePanelId) return false;
  if (id !== null && activePanelId !== id) return false;
  const prev = panels.get(activePanelId);
  activePanelId = null;
  prev?.onClose?.();
  renderHud();
  return true;
}

export function togglePanel(id) {
  if (isPanelOpen(id)) {
    closePanel(id);
    return false;
  }
  return openPanel(id);
}

export function registerCardSlot(id, renderFn, { order = 50 } = {}) {
  if (!id || typeof renderFn !== "function") {
    throw new Error("registerCardSlot requires (id, renderFn)");
  }
  cardSlots.set(id, { id, render: renderFn, order });
}

export function ensureHudStyle() {
  if (hudStyleInjected || document.getElementById(HUD_STYLE_ID)) {
    hudStyleInjected = true;
    return;
  }
  const css = `
    #${HUD_ID} {
      position: fixed;
      right: 16px;
      bottom: 16px;
      z-index: 2147483640;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 8px;
      max-width: calc(100vw - 32px);
      pointer-events: none;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-size: 12px;
      line-height: 1.45;
      color: #1f1f1f;
    }
    #${HUD_ID} .gw-card,
    #${HUD_ID} .gw-status,
    #${HUD_ID} .gw-toast,
    #${HUD_ID} .gw-dock {
      pointer-events: auto;
      background: #ffffff;
      color: #1f1f1f;
      border: 1px solid rgba(31, 31, 31, 0.14);
      border-radius: 12px;
      box-shadow: 0 6px 24px rgba(0, 0, 0, 0.14);
      box-sizing: border-box;
    }
    #${HUD_ID}.gw-dark .gw-card,
    #${HUD_ID}.gw-dark .gw-status,
    #${HUD_ID}.gw-dark .gw-toast,
    #${HUD_ID}.gw-dark .gw-dock {
      background: #1e1f20;
      color: #e3e3e3;
      border-color: rgba(255, 255, 255, 0.14);
      box-shadow: 0 8px 28px rgba(0, 0, 0, 0.45);
    }
    #${HUD_ID} .gw-dock {
      padding: 4px 6px;
      display: flex;
      align-items: center;
      gap: 6px;
      border-radius: 999px;
      width: fit-content;
      max-width: 100%;
      overflow-x: auto;
      scrollbar-width: none;
    }
    #${HUD_ID} .gw-dock::-webkit-scrollbar {
      display: none;
    }
    #${HUD_ID} .gw-dock .gw-close {
      flex-shrink: 0;
    }
    #${HUD_ID} .gw-dock-btn {
      appearance: none;
      border: none;
      background: transparent;
      color: inherit;
      border-radius: 999px;
      padding: 4px 8px;
      font-size: 11.5px;
      font-family: inherit;
      cursor: pointer;
      white-space: nowrap;
      flex-shrink: 0;
    }
    #${HUD_ID} .gw-dock-btn:hover {
      background: rgba(31, 31, 31, 0.08);
    }
    #${HUD_ID}.gw-dark .gw-dock-btn:hover {
      background: rgba(255, 255, 255, 0.12);
    }
    #${HUD_ID} .gw-dock-btn:disabled {
      opacity: 0.55;
      cursor: default;
    }
    #${HUD_ID} .gw-switch-toggle {
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }
    #${HUD_ID} .gw-switch-dot {
      width: 7px;
      height: 7px;
      border-radius: 999px;
      flex: none;
    }
    #${HUD_ID} .gw-switch-on .gw-switch-dot {
      background: #1e8e3e;
    }
    #${HUD_ID}.gw-dark .gw-switch-on .gw-switch-dot {
      background: #81c995;
    }
    #${HUD_ID} .gw-switch-off {
      opacity: 0.62;
    }
    #${HUD_ID} .gw-switch-off .gw-switch-dot {
      background: #80868b;
    }
    #${HUD_ID} .gw-counter {
      font-size: 11px;
      opacity: 0.72;
      padding: 0 4px;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      flex-shrink: 0;
    }
    #${HUD_ID} .gw-card {
      width: min(400px, calc(100vw - 32px));
      padding: 10px 12px;
    }
    #${HUD_ID} .gw-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-weight: 600;
    }
    #${HUD_ID} .gw-meta {
      margin-top: 4px;
      opacity: 0.85;
      word-break: break-word;
    }
    #${HUD_ID} .gw-summary {
      margin-top: 4px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
      opacity: 0.78;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    #${HUD_ID} .gw-pre {
      margin: 8px 0 0;
      padding: 8px;
      max-height: 180px;
      overflow: auto;
      border-radius: 8px;
      background: rgba(0, 0, 0, 0.05);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
      white-space: pre-wrap;
      word-break: break-word;
    }
    #${HUD_ID}.gw-dark .gw-pre {
      background: rgba(255, 255, 255, 0.07);
    }
    #${HUD_ID} .gw-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 8px;
    }
    #${HUD_ID} .gw-btn {
      appearance: none;
      border: 1px solid rgba(31, 31, 31, 0.18);
      background: rgba(31, 31, 31, 0.04);
      color: inherit;
      border-radius: 8px;
      padding: 4px 9px;
      font-size: 11.5px;
      cursor: pointer;
      font-family: inherit;
    }
    #${HUD_ID}.gw-dark .gw-btn {
      border-color: rgba(255, 255, 255, 0.2);
      background: rgba(255, 255, 255, 0.06);
    }
    #${HUD_ID} .gw-btn:hover:not(:disabled) {
      filter: brightness(0.95);
    }
    #${HUD_ID}.gw-dark .gw-btn:hover:not(:disabled) {
      background: rgba(255, 255, 255, 0.12);
    }
    #${HUD_ID} .gw-btn:disabled {
      opacity: 0.48;
      cursor: not-allowed;
    }
    #${HUD_ID} .gw-btn-primary {
      background: #0b57d0;
      border-color: #0b57d0;
      color: #ffffff;
    }
    #${HUD_ID}.gw-dark .gw-btn-primary {
      background: #a8c7fa;
      border-color: #a8c7fa;
      color: #062e6f;
      font-weight: 600;
    }
    #${HUD_ID} .gw-close {
      border: none;
      background: transparent;
      color: inherit;
      opacity: 0.65;
      cursor: pointer;
      padding: 0 4px;
      font-size: 14px;
      line-height: 1;
    }
    #${HUD_ID} .gw-status,
    #${HUD_ID} .gw-toast {
      max-width: min(400px, calc(100vw - 32px));
      padding: 6px 10px;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    #${HUD_ID} .gw-pack-card {
      width: min(380px, calc(100vw - 32px));
    }
    #${HUD_ID} .gw-pack-search,
    #${HUD_ID} .gw-pack-input {
      width: 100%;
      box-sizing: border-box;
      padding: 5px 8px;
      border-radius: 8px;
      border: 1px solid rgba(31, 31, 31, 0.2);
      background: rgba(31, 31, 31, 0.03);
      color: inherit;
      font-size: 11.5px;
      font-family: inherit;
      outline: none;
    }
    #${HUD_ID}.gw-dark .gw-pack-search,
    #${HUD_ID}.gw-dark .gw-pack-input {
      border-color: rgba(255, 255, 255, 0.2);
      background: rgba(255, 255, 255, 0.06);
    }
    #${HUD_ID} .gw-pack-list {
      margin-top: 8px;
      max-height: 260px;
      overflow: auto;
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding-right: 2px;
    }
    #${HUD_ID} .gw-pack-group-title {
      font-size: 11px;
      font-weight: 600;
      opacity: 0.72;
      margin-bottom: 4px;
    }
    #${HUD_ID} .gw-pack-items {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
    }
    #${HUD_ID} .gw-pack-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 3px 8px;
      border-radius: 999px;
      border: 1px solid rgba(31, 31, 31, 0.16);
      background: rgba(31, 31, 31, 0.03);
      color: inherit;
      font-size: 11.5px;
      cursor: pointer;
      user-select: none;
      max-width: 100%;
    }
    #${HUD_ID}.gw-dark .gw-pack-chip {
      border-color: rgba(255, 255, 255, 0.18);
      background: rgba(255, 255, 255, 0.05);
    }
    #${HUD_ID} .gw-pack-chip.gw-selected {
      background: #0b57d0;
      border-color: #0b57d0;
      color: #ffffff;
    }
    #${HUD_ID}.gw-dark .gw-pack-chip.gw-selected {
      background: #a8c7fa;
      border-color: #a8c7fa;
      color: #062e6f;
      font-weight: 600;
    }
    #${HUD_ID} .gw-pack-chip.gw-missing {
      opacity: 0.45;
      cursor: not-allowed;
    }
    #${HUD_ID} .gw-pack-tag {
      font-size: 10px;
      opacity: 0.75;
    }
    #${HUD_ID} .gw-pack-del {
      border: none;
      background: transparent;
      color: inherit;
      cursor: pointer;
      padding: 0 2px;
      font-size: 12px;
      line-height: 1;
      opacity: 0.72;
    }
    #${HUD_ID} .gw-pack-custom-row {
      display: flex;
      gap: 6px;
      margin-top: 8px;
    }
    #${HUD_ID} .gw-pack-custom-row .gw-pack-input {
      flex: 1;
      min-width: 0;
    }
    #${HUD_ID} .gw-pack-status {
      margin-top: 6px;
      font-size: 11px;
      opacity: 0.85;
      word-break: break-word;
    }
    #${HUD_ID} .gw-pack-error {
      margin-top: 6px;
      font-size: 11px;
      color: #b3261e;
      word-break: break-word;
    }
    #${HUD_ID}.gw-dark .gw-pack-error {
      color: #f2b8b5;
    }
    #${HUD_ID} .gw-pack-option {
      margin-top: 8px;
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 11.5px;
      opacity: 0.88;
      cursor: pointer;
      user-select: none;
    }
    #${HUD_ID} .gw-patch-card {
      width: min(480px, calc(100vw - 32px));
    }
    #${HUD_ID} .gw-patch-dropzone {
      margin-top: 8px;
      padding: 8px 10px;
      border-radius: 8px;
      border: 1px dashed rgba(31, 31, 31, 0.24);
      background: rgba(31, 31, 31, 0.025);
      font-size: 11px;
      opacity: 0.82;
      text-align: center;
    }
    #${HUD_ID}.gw-dark .gw-patch-dropzone {
      border-color: rgba(255, 255, 255, 0.24);
      background: rgba(255, 255, 255, 0.04);
    }
    #${HUD_ID} .gw-patch-list {
      margin-top: 8px;
      max-height: 300px;
      overflow: auto;
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding-right: 2px;
    }
    #${HUD_ID} .gw-patch-item {
      padding: 8px 10px;
      border-radius: 10px;
      border: 1px solid rgba(31, 31, 31, 0.14);
      background: rgba(31, 31, 31, 0.025);
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    #${HUD_ID}.gw-dark .gw-patch-item {
      border-color: rgba(255, 255, 255, 0.15);
      background: rgba(255, 255, 255, 0.04);
    }
    #${HUD_ID} .gw-patch-item.gw-patch-conflict {
      border-color: rgba(179, 38, 30, 0.45);
      background: rgba(179, 38, 30, 0.06);
    }
    #${HUD_ID}.gw-dark .gw-patch-item.gw-patch-conflict {
      border-color: rgba(242, 184, 181, 0.45);
      background: rgba(242, 184, 181, 0.08);
    }
    #${HUD_ID} .gw-patch-item.gw-patch-applied {
      border-color: rgba(20, 108, 46, 0.45);
      background: rgba(20, 108, 46, 0.06);
    }
    #${HUD_ID}.gw-dark .gw-patch-item.gw-patch-applied {
      border-color: rgba(129, 201, 149, 0.45);
      background: rgba(129, 201, 149, 0.08);
    }
    #${HUD_ID} .gw-patch-head {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      font-weight: 600;
      word-break: break-all;
    }
    #${HUD_ID} .gw-patch-meta {
      font-size: 11px;
      opacity: 0.78;
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
    }
    #${HUD_ID} .gw-patch-repo-row {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    #${HUD_ID} .gw-patch-select {
      flex: 1;
      min-width: 0;
      padding: 3px 6px;
      border-radius: 6px;
      border: 1px solid rgba(31, 31, 31, 0.2);
      background: rgba(255, 255, 255, 0.85);
      color: inherit;
      font-size: 11px;
    }
    #${HUD_ID}.gw-dark .gw-patch-select {
      border-color: rgba(255, 255, 255, 0.22);
      background: rgba(32, 33, 36, 0.92);
      color: #e3e3e3;
    }
    #${HUD_ID} .gw-patch-ok {
      font-size: 11px;
      color: #146c2e;
      font-weight: 500;
    }
    #${HUD_ID}.gw-dark .gw-patch-ok {
      color: #81c995;
    }
    #${HUD_ID} .gw-patch-warn {
      font-size: 11px;
      color: #9a6700;
    }
    #${HUD_ID}.gw-dark .gw-patch-warn {
      color: #fdd663;
    }
    #${HUD_ID} .gw-patch-err {
      font-size: 11px;
      color: #b3261e;
      font-weight: 600;
    }
    #${HUD_ID}.gw-dark .gw-patch-err {
      color: #f2b8b5;
    }
    #${HUD_ID} .gw-patch-detail {
      margin: 2px 0 0;
      padding: 6px 8px;
      border-radius: 6px;
      background: rgba(0, 0, 0, 0.06);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 10.5px;
      line-height: 1.35;
      max-height: 96px;
      overflow: auto;
      white-space: pre-wrap;
      word-break: break-word;
    }
    #${HUD_ID}.gw-dark .gw-patch-detail {
      background: rgba(0, 0, 0, 0.35);
    }
    #${HUD_ID} .gw-patch-dropzone.gw-dragover {
      border-color: #0b57d0;
      background: rgba(11, 87, 208, 0.08);
      opacity: 1;
    }
    #${HUD_ID}.gw-dark .gw-patch-dropzone.gw-dragover {
      border-color: #a8c7fa;
      background: rgba(168, 199, 250, 0.14);
    }
    #${HUD_ID} .gw-patch-toolbar {
      margin-top: 8px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      flex-wrap: wrap;
      font-size: 11px;
    }
    #${HUD_ID} .gw-patch-toolbar-summary {
      opacity: 0.78;
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    #${HUD_ID} .gw-patch-toolbar-actions {
      display: flex;
      align-items: center;
      gap: 4px;
      flex-wrap: wrap;
    }
    #${HUD_ID} .gw-patch-link-btn {
      border: 0;
      background: transparent;
      color: #0b57d0;
      cursor: pointer;
      padding: 0 2px;
      font-size: 11px;
      font-weight: 500;
    }
    #${HUD_ID}.gw-dark .gw-patch-link-btn {
      color: #a8c7fa;
    }
    #${HUD_ID} .gw-patch-link-btn:hover {
      text-decoration: underline;
    }
    #${HUD_ID} .gw-patch-head-name {
      flex: 1;
      min-width: 0;
      word-break: break-all;
    }
    #${HUD_ID} .gw-patch-del {
      border: 0;
      background: transparent;
      color: inherit;
      opacity: 0.52;
      cursor: pointer;
      padding: 0 4px;
      border-radius: 4px;
      font-size: 14px;
      line-height: 1.1;
      flex-shrink: 0;
    }
    #${HUD_ID} .gw-patch-del:hover:not(:disabled) {
      opacity: 1;
      color: #b3261e;
      background: rgba(179, 38, 30, 0.1);
    }
    #${HUD_ID}.gw-dark .gw-patch-del:hover:not(:disabled) {
      color: #f2b8b5;
      background: rgba(242, 184, 181, 0.16);
    }
    #${HUD_ID} .gw-btn-danger {
      background: #b3261e;
      border-color: #b3261e;
      color: #fff;
    }
    #${HUD_ID}.gw-dark .gw-btn-danger {
      background: #f2b8b5;
      border-color: #f2b8b5;
      color: #601410;
    }
    #${HUD_ID} .gw-patch-files-btn {
      border: 0;
      background: transparent;
      color: inherit;
      cursor: pointer;
      padding: 0;
      font-size: 11px;
      text-decoration: underline dotted;
      text-underline-offset: 2px;
    }
    #${HUD_ID} .gw-patch-files-list {
      margin: 2px 0 0;
      padding: 4px 8px;
      border-radius: 6px;
      background: rgba(0, 0, 0, 0.045);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 10.5px;
      line-height: 1.4;
      max-height: 84px;
      overflow: auto;
      word-break: break-all;
    }
    #${HUD_ID}.gw-dark .gw-patch-files-list {
      background: rgba(255, 255, 255, 0.06);
    }
    #${HUD_ID} .gw-patch-make-btn {
      width: 112px;
      flex: 0 0 112px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      box-sizing: border-box;
      padding-left: 6px;
      padding-right: 6px;
      text-align: center;
    }
    #${HUD_ID} .gw-patch-make-btn.gw-patch-make-unsupported {
      background: rgba(31, 31, 31, 0.08);
      border-color: rgba(31, 31, 31, 0.14);
      color: rgba(31, 31, 31, 0.52);
      opacity: 0.78;
    }
    #${HUD_ID}.gw-dark .gw-patch-make-btn.gw-patch-make-unsupported {
      background: rgba(255, 255, 255, 0.08);
      border-color: rgba(255, 255, 255, 0.14);
      color: rgba(227, 227, 227, 0.48);
      opacity: 0.78;
    }
    #${HUD_ID} .gw-patch-term-btn {
      width: 26px;
      height: 24px;
      flex: 0 0 26px;
      padding: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      box-sizing: border-box;
    }
    #${HUD_ID} .gw-patch-term-icon {
      display: block;
      width: 14px;
      height: 14px;
    }
    #${HUD_ID} .gw-quota-dock {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-variant-numeric: tabular-nums;
    }
    #${HUD_ID} .gw-quota-dot {
      width: 7px;
      height: 7px;
      border-radius: 999px;
      flex: none;
      background: #80868b;
    }
    #${HUD_ID} .gw-quota-ok {
      color: #146c2e;
    }
    #${HUD_ID}.gw-dark .gw-quota-ok {
      color: #81c995;
    }
    #${HUD_ID} .gw-quota-ok .gw-quota-dot,
    #${HUD_ID} .gw-quota-fill-ok {
      background: #1e8e3e;
    }
    #${HUD_ID}.gw-dark .gw-quota-ok .gw-quota-dot,
    #${HUD_ID}.gw-dark .gw-quota-fill-ok {
      background: #81c995;
    }
    #${HUD_ID} .gw-quota-warn {
      color: #9a6700;
    }
    #${HUD_ID}.gw-dark .gw-quota-warn {
      color: #fdd663;
    }
    #${HUD_ID} .gw-quota-warn .gw-quota-dot,
    #${HUD_ID} .gw-quota-fill-warn {
      background: #d97706;
    }
    #${HUD_ID}.gw-dark .gw-quota-warn .gw-quota-dot,
    #${HUD_ID}.gw-dark .gw-quota-fill-warn {
      background: #fdd663;
    }
    #${HUD_ID} .gw-quota-danger {
      color: #b3261e;
      font-weight: 600;
    }
    #${HUD_ID}.gw-dark .gw-quota-danger {
      color: #f2b8b5;
      font-weight: 600;
    }
    #${HUD_ID} .gw-quota-danger .gw-quota-dot,
    #${HUD_ID} .gw-quota-fill-danger {
      background: #b3261e;
    }
    #${HUD_ID}.gw-dark .gw-quota-danger .gw-quota-dot,
    #${HUD_ID}.gw-dark .gw-quota-fill-danger {
      background: #f2b8b5;
    }
    #${HUD_ID} .gw-quota-muted {
      opacity: 0.68;
    }
    #${HUD_ID} .gw-quota-card {
      width: min(340px, calc(100vw - 32px));
    }
    #${HUD_ID} .gw-quota-title {
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    #${HUD_ID} .gw-quota-tier {
      font-size: 10.5px;
      font-weight: 600;
      padding: 1px 6px;
      border-radius: 999px;
      background: rgba(11, 87, 208, 0.12);
      color: #0b57d0;
    }
    #${HUD_ID}.gw-dark .gw-quota-tier {
      background: rgba(168, 199, 250, 0.18);
      color: #a8c7fa;
    }
    #${HUD_ID} .gw-quota-body {
      margin-top: 8px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    #${HUD_ID} .gw-quota-row {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    #${HUD_ID} .gw-quota-row-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 11.5px;
    }
    #${HUD_ID} .gw-quota-pct {
      font-weight: 600;
      font-variant-numeric: tabular-nums;
    }
    #${HUD_ID} .gw-quota-bar-track {
      height: 6px;
      border-radius: 999px;
      overflow: hidden;
      background: rgba(31, 31, 31, 0.1);
    }
    #${HUD_ID}.gw-dark .gw-quota-bar-track {
      background: rgba(255, 255, 255, 0.14);
    }
    #${HUD_ID} .gw-quota-bar-fill {
      height: 100%;
      border-radius: 999px;
      transition: width 0.2s ease;
    }
    #${HUD_ID} .gw-quota-reset {
      font-size: 11px;
      opacity: 0.78;
      font-variant-numeric: tabular-nums;
    }
    #${HUD_ID} .gw-quota-credits {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding-top: 4px;
      border-top: 1px solid rgba(31, 31, 31, 0.1);
      font-size: 11.5px;
    }
    #${HUD_ID}.gw-dark .gw-quota-credits {
      border-top-color: rgba(255, 255, 255, 0.12);
    }
    #${HUD_ID} .gw-quota-error {
      padding: 6px 8px;
      border-radius: 8px;
      background: rgba(179, 38, 30, 0.08);
      color: #b3261e;
      font-size: 11px;
      word-break: break-word;
    }
    #${HUD_ID}.gw-dark .gw-quota-error {
      background: rgba(242, 184, 181, 0.12);
      color: #f2b8b5;
    }
    #${HUD_ID} .gw-quota-hint {
      margin-top: 3px;
      opacity: 0.85;
      font-size: 10.5px;
    }
    #${HUD_ID} .gw-quota-foot {
      margin-top: 10px;
      padding-top: 8px;
      border-top: 1px solid rgba(31, 31, 31, 0.1);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    #${HUD_ID}.gw-dark .gw-quota-foot {
      border-top-color: rgba(255, 255, 255, 0.12);
    }
    #${HUD_ID} .gw-quota-updated {
      font-size: 11px;
      opacity: 0.72;
    }
    #${HUD_ID} .gw-quota-foot-actions {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    #${HUD_ID} .gw-quota-link {
      text-decoration: none;
      display: inline-flex;
      align-items: center;
    }
    #${HUD_ID} .gw-backend-dock {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-variant-numeric: tabular-nums;
    }
    #${HUD_ID} .gw-backend-dot {
      width: 7px;
      height: 7px;
      border-radius: 999px;
      flex: none;
      background: #80868b;
    }
    #${HUD_ID} .gw-backend-online {
      background: #1e8e3e;
    }
    #${HUD_ID}.gw-dark .gw-backend-online {
      background: #81c995;
    }
    #${HUD_ID} .gw-backend-offline {
      background: #d93025;
    }
    #${HUD_ID}.gw-dark .gw-backend-offline {
      background: #f28b82;
    }
    #${HUD_ID} .gw-backend-card {
      width: min(440px, calc(100vw - 32px));
    }
    #${HUD_ID} .gw-backend-head-actions {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    #${HUD_ID} .gw-backend-binding {
      margin-top: 6px;
      padding: 5px 8px;
      border-radius: 8px;
      background: rgba(31, 31, 31, 0.04);
      font-size: 11px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    #${HUD_ID}.gw-dark .gw-backend-binding {
      background: rgba(255, 255, 255, 0.06);
    }
    #${HUD_ID} .gw-backend-list {
      margin-top: 8px;
      max-height: 240px;
      overflow: auto;
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding-right: 2px;
    }
    #${HUD_ID} .gw-backend-item {
      padding: 7px 9px;
      border-radius: 10px;
      border: 1px solid rgba(31, 31, 31, 0.14);
      background: rgba(31, 31, 31, 0.025);
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    #${HUD_ID}.gw-dark .gw-backend-item {
      border-color: rgba(255, 255, 255, 0.15);
      background: rgba(255, 255, 255, 0.04);
    }
    #${HUD_ID} .gw-backend-item.gw-backend-active {
      border-color: rgba(11, 87, 208, 0.45);
      background: rgba(11, 87, 208, 0.06);
    }
    #${HUD_ID}.gw-dark .gw-backend-item.gw-backend-active {
      border-color: rgba(168, 199, 250, 0.48);
      background: rgba(168, 199, 250, 0.1);
    }
    #${HUD_ID} .gw-backend-item-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    #${HUD_ID} .gw-backend-item-title {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      font-weight: 600;
      font-size: 12px;
    }
    #${HUD_ID} .gw-backend-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    #${HUD_ID} .gw-backend-badge {
      font-size: 10px;
      font-weight: 500;
      padding: 1px 5px;
      border-radius: 999px;
      border: 1px solid rgba(31, 31, 31, 0.18);
      opacity: 0.82;
      flex: none;
    }
    #${HUD_ID}.gw-dark .gw-backend-badge {
      border-color: rgba(255, 255, 255, 0.22);
    }
    #${HUD_ID} .gw-backend-badge-active {
      border-color: #0b57d0;
      color: #0b57d0;
      opacity: 1;
    }
    #${HUD_ID}.gw-dark .gw-backend-badge-active {
      border-color: #a8c7fa;
      color: #a8c7fa;
    }
    #${HUD_ID} .gw-backend-item-actions {
      display: flex;
      align-items: center;
      gap: 4px;
      flex: none;
    }
    #${HUD_ID} .gw-backend-item-meta {
      font-size: 11px;
      opacity: 0.76;
      padding-left: 13px;
      word-break: break-all;
    }
    #${HUD_ID} .gw-backend-form {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-top: 8px;
    }
    #${HUD_ID} .gw-backend-port-input {
      width: 108px;
      flex: 0 0 108px;
    }
    #${HUD_ID} .gw-backend-name-input {
      flex: 1;
      min-width: 0;
    }
  `;
  if (typeof GM_addStyle === "function") {
    GM_addStyle(css);
    hudStyleInjected = true;
    return;
  }
  const style = document.createElement("style");
  style.id = HUD_STYLE_ID;
  style.textContent = css;
  (document.head || document.documentElement).appendChild(style);
  hudStyleInjected = true;
}

function sortedDockItems() {
  return [...dockItems.values()].sort(
    (a, b) => (a.order ?? 50) - (b.order ?? 50) || a.id.localeCompare(b.id),
  );
}

function renderDock() {
  const route = currentRouteInfo();
  if (!route.inApp) return null;
  const ordered = sortedDockItems();
  if (dockCollapsed) {
    const statusParts = [];
    for (const item of ordered) {
      if (typeof item.getStatusText === "function") {
        const text = item.getStatusText(route);
        if (text) statusParts.push(text);
      }
    }
    const suffix = statusParts.length > 0 ? `（${statusParts.join("，")}）` : "";
    return domEl(
      "div",
      { className: "gw-dock" },
      domEl(
        "button",
        {
          type: "button",
          className: "gw-dock-btn",
          title: `展开 Gemini-Watch 工具栏${suffix}`,
          onClick: toggleDockCollapsed,
        },
        ">_",
      ),
    );
  }

  const busy = isBusy();
  const nodes = [];
  for (const item of ordered) {
    if (typeof item.when === "function" && !item.when(route)) continue;
    const rendered = item.render({ route, busy });
    if (!rendered) continue;
    if (Array.isArray(rendered)) {
      for (const el of rendered) {
        if (el) nodes.push(el);
      }
    } else {
      nodes.push(rendered);
    }
  }
  nodes.push(
    domEl(
      "button",
      {
        type: "button",
        className: "gw-dock-btn",
        title: "收起工具栏",
        "aria-label": "收起工具栏",
        onClick: toggleDockCollapsed,
      },
      "–",
    ),
  );
  return domEl("div", { className: "gw-dock" }, nodes);
}

export function renderHud() {
  const parent = document.body || document.documentElement;
  if (!parent || typeof document.createElement !== "function") return;
  const route = currentRouteInfo();
  const dock = renderDock();

  const cardNodes = [];
  const orderedSlots = [...cardSlots.values()].sort(
    (a, b) => (a.order ?? 50) - (b.order ?? 50) || a.id.localeCompare(b.id),
  );
  for (const slot of orderedSlots) {
    const rendered = slot.render({ route });
    if (!rendered) continue;
    if (Array.isArray(rendered)) {
      for (const el of rendered) {
        if (el) cardNodes.push(el);
      }
    } else {
      cardNodes.push(rendered);
    }
  }

  let panelNode = null;
  if (activePanelId && panels.has(activePanelId)) {
    panelNode = panels.get(activePanelId).render({ route }) || null;
  }

  const hasContent = Boolean(
    runningStatus || toastState || cardNodes.length > 0 || panelNode || dock,
  );
  if (!hasContent) {
    if (hudRoot && hudRoot.isConnected) hudRoot.remove();
    return;
  }

  ensureHudStyle();
  if (!hudRoot) {
    hudRoot = document.createElement("div");
    hudRoot.id = HUD_ID;
  }
  if (!hudRoot.isConnected) {
    parent.appendChild(hudRoot);
  }
  hudRoot.className = isDarkPage() ? "gw-dark" : "";

  const items = [];
  if (toastState) {
    items.push(
      domEl(
        "div",
        { className: "gw-toast", role: "status", "aria-live": "polite" },
        toastState.text,
      ),
    );
  }
  if (runningStatus) {
    items.push(domEl("div", { className: "gw-status" }, runningStatus));
  }
  items.push(...cardNodes);
  if (panelNode) items.push(panelNode);
  if (dock) items.push(dock);

  let restoreInputCls = null;
  let restoreSelStart = null;
  let restoreSelEnd = null;
  const activeEl = document.activeElement;
  const focusableInputClasses = [
    "gw-backend-port-input",
    "gw-backend-name-input",
    "gw-pack-search",
    "gw-pack-input",
  ];
  const matchedFocusCls = activeEl
    ? focusableInputClasses.find((cls) => activeEl.classList?.contains(cls))
    : null;
  if (activeEl && hudRoot && matchedFocusCls) {
    let cur = activeEl.parentElement;
    while (cur) {
      if (cur === hudRoot) {
        restoreInputCls = matchedFocusCls;
        restoreSelStart =
          typeof activeEl.selectionStart === "number" ? activeEl.selectionStart : null;
        restoreSelEnd = typeof activeEl.selectionEnd === "number" ? activeEl.selectionEnd : null;
        break;
      }
      cur = cur.parentElement;
    }
  }
  const savedScrolls = [];
  for (const sel of [".gw-pack-list", ".gw-patch-list", ".gw-backend-list"]) {
    const el = hudRoot.querySelector?.(sel);
    if (el && typeof el.scrollTop === "number" && el.scrollTop > 0) {
      savedScrolls.push([sel, el.scrollTop]);
    }
  }
  hudRoot.replaceChildren(...items);
  for (const [sel, top] of savedScrolls) {
    const el = hudRoot.querySelector?.(sel);
    if (el) el.scrollTop = top;
  }
  if (restoreInputCls) {
    const nextInput = hudRoot.querySelector(`.${restoreInputCls}`);
    if (nextInput && typeof nextInput.focus === "function") {
      nextInput.focus();
      if (restoreSelStart !== null && typeof nextInput.setSelectionRange === "function") {
        try {
          nextInput.setSelectionRange(restoreSelStart, restoreSelEnd ?? restoreSelStart);
        } catch {
          /* ignore */
        }
      }
    }
  }
}

let keyListenerBound = false;

export function initHudKeyListener() {
  if (keyListenerBound) return;
  if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
  keyListenerBound = true;
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && !event.isComposing && activePanelId) {
        closePanel();
        event.preventDefault?.();
        event.stopPropagation?.();
      }
    },
    true,
  );
}
