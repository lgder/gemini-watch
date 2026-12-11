import * as composer from "./composer.mjs";
import * as dom from "./dom.mjs";
import * as hud from "./hud.mjs";
import { markdownOf } from "./markdown.mjs";
import * as observer from "./observer.mjs";
import * as relay from "./relay.mjs";
import { initStorageListener, onStorage } from "./storage.mjs";

export function boot(modules = [], { version = "1.0.0" } = {}) {
  relay.setVersion(version);
  initStorageListener();
  hud.initHudKeyListener();
  relay.syncConversationRoute(dom.currentRouteInfo().conversationId);
  observer.onRouteChange(() => {
    relay.syncConversationRoute(dom.currentRouteInfo().conversationId);
  });
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener(
      "click",
      (ev) => {
        const anchor = ev?.target?.closest?.('a[href*="/app/"]');
        if (!anchor) return;
        if (!dom.currentRouteInfo().conversationId) {
          relay.clearDraftPort();
        }
      },
      true,
    );
  }

  const ctx = {
    version,
    relay,
    dom,
    markdown: { markdownOf },
    composer,
    storage: { onStorage },
    hud,
    observer,
    // 常用顶层便捷别名
    onStorage,
    onDomMutation: observer.onDomMutation,
    onRouteChange: observer.onRouteChange,
    onBeforeReplySend: observer.onBeforeReplySend,
    onReplyComplete: observer.onReplyComplete,
    registerDockItem: hud.registerDockItem,
    registerPanel: hud.registerPanel,
    registerCardSlot: hud.registerCardSlot,
    openPanel: hud.openPanel,
    closePanel: hud.closePanel,
    togglePanel: hud.togglePanel,
    isPanelOpen: hud.isPanelOpen,
    withBusy: hud.withBusy,
    isBusy: hud.isBusy,
    setRunningStatus: hud.setRunningStatus,
    showToast: hud.showToast,
    renderHud: hud.renderHud,
    reportDiag: relay.reportDiag,
    onBackendChange: relay.onBackendChange,
    enqueueModeMenuTask: dom.enqueueModeMenuTask,
  };

  const sortedModules = [...modules]
    .filter((m) => m && typeof m.register === "function")
    .sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || String(a.name ?? "").localeCompare(String(b.name ?? "")));

  const registeredNames = [];
  const initCallbacks = [];
  const mergedHooks = {
    version,
    getModules: () => [...registeredNames],
    markdownOf,
    scan: observer.scan,
    schedule: observer.schedule,
    onBeforeReplySend: observer.onBeforeReplySend,
    onReplyComplete: observer.onReplyComplete,
    renderHud: hud.renderHud,
    showToast: hud.showToast,
    setRunningStatus: hud.setRunningStatus,
    openPanel: hud.openPanel,
    closePanel: hud.closePanel,
    togglePanel: hud.togglePanel,
    isPanelOpen: hud.isPanelOpen,
    getActivePanelId: hud.getActivePanelId,
    toggleDockCollapsed: hud.toggleDockCollapsed,
    isDockCollapsed: hud.isDockCollapsed,
    insertIntoComposer: composer.insertIntoComposer,
    fillComposerAndSend: composer.fillComposerAndSend,
    attachTextAsFileToComposer: composer.attachTextAsFileToComposer,
    attachFilesToComposer: composer.attachFilesToComposer,
    switchToTaskMode: composer.switchToTaskMode,
    placeCaretAtLeadingBlankLine: composer.placeCaretAtLeadingBlankLine,
    captureComposerCaret: composer.captureComposerCaret,
    restoreComposerCaret: composer.restoreComposerCaret,
    formatRelativeTime: dom.formatRelativeTime,
    enqueueModeMenuTask: dom.enqueueModeMenuTask,
    waitModeMenuIdle: dom.waitModeMenuIdle,
    getActivePort: relay.getActivePort,
    getActiveBackend: relay.getActiveBackend,
    getBackendsState: relay.getBackendsState,
    selectBackendForCurrentConversation: relay.selectBackendForCurrentConversation,
    clearCurrentConversationBinding: relay.clearCurrentConversationBinding,
    setDefaultBackend: relay.setDefaultBackend,
    upsertBackend: relay.upsertBackend,
    removeBackend: relay.removeBackend,
    probeBackendHealth: relay.probeBackendHealth,
    probeAllBackends: relay.probeAllBackends,
    syncConversationRoute: relay.syncConversationRoute,
  };

  for (const mod of sortedModules) {
    const name = mod.name || "anonymous";
    registeredNames.push(name);
    const res = mod.register(ctx);
    if (res && typeof res === "object") {
      if (res.testHooks && typeof res.testHooks === "object") {
        Object.assign(mergedHooks, res.testHooks);
      }
      if (typeof res.init === "function") {
        initCallbacks.push(res.init);
      }
    }
  }

  relay.onBackendChange((ev) => {
    if (ev && ev.prevPort !== ev.nextPort) {
      relay.sendHello(registeredNames, ev.nextPort);
    }
    hud.renderHud();
  });

  observer.startObserver();

  if (typeof window !== "undefined") {
    window.__geminiWatch = mergedHooks;
  }

  if (typeof globalThis.__GEMINI_WATCH_TEST__ === "function") {
    globalThis.__GEMINI_WATCH_TEST__(mergedHooks);
  } else {
    observer.syncInitialRoute();
    hud.renderHud();
    observer.scan();
    for (const init of initCallbacks) {
      try {
        init();
      } catch (err) {
        console.warn("[gemini-watch] module init error", err);
      }
    }
    relay.sendHello(registeredNames);
  }

  return mergedHooks;
}
