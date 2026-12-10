export const QUOTA_RPC_ID = "jSf9Qc";
const QUOTA_PANEL_ID = "quota";
const QUOTA_THROTTLE_MS = 15_000;
const QUOTA_REPLY_DELAY_MS = 1_500;
const QUOTA_RESET_BUFFER_MS = 5_000;
const QUOTA_RESET_RETRY_MS = 30_000;
const QUOTA_WIZ_POLL_MS = 200;
const QUOTA_WIZ_MAX_ATTEMPTS = 25;
const QUOTA_PANEL_TICK_MS = 30_000;
const QUOTA_MAX_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const QUOTA_WARN_PERCENT = 75;
const QUOTA_DANGER_PERCENT = 90;

const TIER_LABELS = {
  1: "Free",
  2: "Pro",
  3: "Ultra",
  4: "Plus",
  6: "Ultra",
};

const ACCOUNT_PREFIX_RE = /^(\/u\/\d+)(?:\/|$)/;

export function extractAccountPrefix(pathname = "") {
  const m = ACCOUNT_PREFIX_RE.exec(String(pathname ?? ""));
  return m ? m[1] : "";
}

export function getQuotaLevel(percent) {
  const n = Number(percent);
  if (!Number.isFinite(n)) return "unknown";
  if (n >= QUOTA_DANGER_PERCENT) return "danger";
  if (n >= QUOTA_WARN_PERCENT) return "warn";
  return "ok";
}

export function formatCountdown(targetMs, nowMs = Date.now()) {
  const ts = Number(targetMs);
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const diffSec = Math.floor((ts - nowMs) / 1000);
  if (diffSec <= 0) return "即将重置";
  const totalMin = Math.ceil(diffSec / 60);
  if (totalMin < 60) return `${totalMin}m 后重置`;
  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 24) {
    return remMin > 0 ? `${totalHours}h ${remMin}m 后重置` : `${totalHours}h 后重置`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h 后重置` : `${days}d 后重置`;
}

export function formatCompactCountdown(targetMs, nowMs = Date.now()) {
  const ts = Number(targetMs);
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const diffSec = Math.floor((ts - nowMs) / 1000);
  if (diffSec <= 0) return "0m";
  const totalMin = Math.ceil(diffSec / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 24) {
    return remMin > 0 ? `${totalHours}h${remMin}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d${remHours}h` : `${days}d`;
}

export function formatResetClock(targetMs) {
  const ts = Number(targetMs);
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mi}`;
}

export function formatLocalResetTime(targetMs) {
  const ts = Number(targetMs);
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}/${dd} ${hh}:${mi}`;
}

function parseWindowRow(rows, kind) {
  const row = rows.find((item) => Array.isArray(item) && item[2] === kind);
  if (!row) return null;
  if (row[1] === null || row[1] === undefined || row[1] === "") return null;
  const rawRatio = Number(row[1]);
  if (!Number.isFinite(rawRatio)) return null;
  const usedRatio = Math.min(1, Math.max(0, rawRatio));
  const usedPercent = Math.min(100, Math.max(0, Math.round(usedRatio * 100)));
  const resetSecRaw = Number(row[3]?.[0]?.[0]);
  const resetSec = Number.isFinite(resetSecRaw) && resetSecRaw > 0 ? resetSecRaw : null;
  const resetAtMs = resetSec !== null ? resetSec * 1000 : null;
  const remainingRaw = row[0];
  const remaining = Number.isFinite(Number(remainingRaw)) && remainingRaw !== null ? Number(remainingRaw) : null;
  return {
    kind,
    remaining,
    usedRatio,
    usedPercent,
    resetSec,
    resetAtMs,
  };
}

function findWrbFrame(node, rpcId) {
  if (!Array.isArray(node)) return null;
  if (node[0] === "wrb.fr" && node[1] === rpcId) return node;
  for (const child of node) {
    if (Array.isArray(child)) {
      const hit = findWrbFrame(child, rpcId);
      if (hit) return hit;
    }
  }
  return null;
}

export function parseBatchExecuteResponse(text, rpcId = QUOTA_RPC_ID) {
  const raw = String(text ?? "");
  if (!raw.trim()) {
    return { ok: false, reason: "empty_response", message: "接口返回空响应" };
  }
  const stripped = raw.replace(/^\)\]\}'\s*/, "");
  if (/^\s*</.test(stripped)) {
    return { ok: false, reason: "html_response", message: "返回非 JSON（登录态可能已失效）" };
  }

  let frame = null;
  for (const line of stripped.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("[")) continue;
    try {
      const parsed = JSON.parse(trimmed);
      const hit = findWrbFrame(parsed, rpcId);
      if (hit) {
        frame = hit;
        break;
      }
    } catch {
      /* 忽略非完整 JSON 行（例如分块长度行） */
    }
  }

  if (!frame) {
    return {
      ok: false,
      reason: "frame_not_found",
      message: `未找到 ${rpcId} 响应帧（rpcid 可能已变更）`,
    };
  }

  if (typeof frame[2] !== "string" || !frame[2].trim()) {
    return {
      ok: false,
      reason: "empty_payload",
      message: "额度载荷为空（登录态可能失效或接口变更）",
    };
  }

  let payload;
  try {
    payload = JSON.parse(frame[2]);
  } catch {
    return { ok: false, reason: "invalid_payload_json", message: "额度载荷 JSON 解析失败" };
  }

  if (!Array.isArray(payload)) {
    return { ok: false, reason: "invalid_payload_shape", message: "额度载荷结构异常" };
  }

  const tierCode = payload[0];
  const tier =
    TIER_LABELS[tierCode] ?? (tierCode !== undefined && tierCode !== null ? `Unknown(${tierCode})` : "Unknown");
  const rows = Array.isArray(payload[1]) ? payload[1] : [];
  const fiveHour = parseWindowRow(rows, 1);
  const weekly = parseWindowRow(rows, 2);
  const creditsRow = rows.find((item) => Array.isArray(item) && item[2] === 3);
  const creditsRaw = creditsRow?.[0];
  const credits =
    creditsRaw !== undefined && creditsRaw !== null && Number.isFinite(Number(creditsRaw))
      ? Number(creditsRaw)
      : null;

  if (!fiveHour && !weekly) {
    return { ok: false, reason: "empty_quota_rows", message: "未解析到 5h/周额度窗口" };
  }

  return {
    ok: true,
    data: {
      tierCode,
      tier,
      fiveHour,
      weekly,
      credits,
    },
  };
}

function getPageWindow() {
  try {
    if (typeof unsafeWindow !== "undefined" && unsafeWindow) return unsafeWindow;
  } catch {
    /* ignore */
  }
  return typeof window !== "undefined" ? window : null;
}

function readWizData() {
  const sources = [];
  const pageWin = getPageWindow();
  if (pageWin) sources.push(pageWin);
  if (typeof window !== "undefined" && window !== pageWin) sources.push(window);

  for (const win of sources) {
    try {
      const wiz = win?.WIZ_global_data;
      if (!wiz || typeof wiz !== "object") continue;
      const snlm0e = typeof wiz.SNlM0e === "string" ? wiz.SNlM0e : String(wiz.SNlM0e ?? "");
      const cfb2h = typeof wiz.cfb2h === "string" ? wiz.cfb2h : String(wiz.cfb2h ?? "");
      const fdrfje = typeof wiz.FdrFJe === "string" ? wiz.FdrFJe : String(wiz.FdrFJe ?? "");
      const tux5cc = typeof wiz.TuX5cc === "string" ? wiz.TuX5cc : String(wiz.TuX5cc ?? "");
      if (snlm0e) {
        return {
          SNlM0e: snlm0e,
          cfb2h,
          FdrFJe: fdrfje,
          TuX5cc: tux5cc || "zh-CN",
        };
      }
    } catch {
      /* 忽略跨沙箱读取异常 */
    }
  }
  return null;
}

async function pageFetch(url, init) {
  const pageWin = getPageWindow();
  if (pageWin && pageWin !== window && typeof pageWin.fetch === "function") {
    let pending = null;
    try {
      const safeInit =
        typeof cloneInto === "function" ? cloneInto(init, pageWin, { cloneFunctions: false }) : init;
      pending = pageWin.fetch(url, safeInit);
    } catch {
      /* 仅捕获 Xray / cloneInto 同步跨沙箱异常，回退到沙箱 fetch */
      pending = null;
    }
    if (pending) return await pending;
  }
  if (typeof globalThis.fetch === "function") {
    return await globalThis.fetch(url, init);
  }
  throw new Error("fetch_unavailable");
}

export function formatCompactSummary(data, nowMs = Date.now()) {
  if (!data) return "";
  const parts = [];
  if (data.fiveHour) {
    const fiveParts = [`${data.fiveHour.usedPercent}%`];
    if (data.fiveHour.resetAtMs) {
      const cd = formatCompactCountdown(data.fiveHour.resetAtMs, nowMs);
      const clock = formatResetClock(data.fiveHour.resetAtMs);
      if (cd) fiveParts.push(cd);
      if (clock) fiveParts.push(clock);
    }
    parts.push(fiveParts.join(" "));
  }
  if (data.weekly) parts.push(`W ${data.weekly.usedPercent}%`);
  return parts.join(" · ");
}

function highestPercent(data) {
  if (!data) return NaN;
  const vals = [];
  if (data.fiveHour) vals.push(data.fiveHour.usedPercent);
  if (data.weekly) vals.push(data.weekly.usedPercent);
  return vals.length > 0 ? Math.max(...vals) : NaN;
}

function collectResetCandidates(data) {
  if (!data) return [];
  const candidates = [];
  if (data.fiveHour?.resetAtMs) candidates.push(data.fiveHour.resetAtMs);
  if (data.weekly?.resetAtMs) candidates.push(data.weekly.resetAtMs);
  return candidates;
}

export default {
  name: "quota",
  order: 70,
  descriptionFragment: "5h/周额度监控",

  register(ctx) {
    const {
      dom,
      renderHud,
      registerDockItem,
      registerPanel,
      togglePanel,
      closePanel,
      isPanelOpen,
      onReplyComplete,
      onRouteChange,
    } = ctx;
    const { domEl, formatRelativeTime } = dom;

    const state = {
      status: "idle", // idle | loading | ready | error
      loading: false,
      data: null,
      lastError: null,
      lastFetchAt: 0,
      lastSuccessAt: 0,
      accountPrefix: extractAccountPrefix(typeof location !== "undefined" ? location.pathname : ""),
      epoch: 0,
      nextResetAtMs: 0,
      pendingResetRefresh: false,
      clockSkewRetried: false,
    };

    let inFlightPromise = null;
    let inFlightEpoch = -1;
    let pendingFollowUp = null;
    let replyTimer = null;
    let throttleTimer = null;
    let resetTimer = null;
    let wizPollTimer = null;
    let panelTickTimer = null;
    let dockTickTimer = null;
    let disposed = false;

    const panelCountdownNodes = new Map();
    let panelUpdatedNode = null;
    let dockButtonNode = null;
    let dockLabelNode = null;

    function clearTimer(id) {
      if (id !== null) clearTimeout(id);
      return null;
    }

    function stopPanelTick() {
      if (panelTickTimer !== null) {
        clearInterval(panelTickTimer);
        panelTickTimer = null;
      }
      panelCountdownNodes.clear();
      panelUpdatedNode = null;
    }

    function updatePanelDynamicText() {
      if (!isPanelOpen(QUOTA_PANEL_ID)) {
        stopPanelTick();
        return;
      }
      const now = Date.now();
      for (const [kind, el] of panelCountdownNodes.entries()) {
        if (!el || !el.isConnected) continue;
        const win = kind === 1 ? state.data?.fiveHour : state.data?.weekly;
        if (win?.resetAtMs) {
          el.textContent = formatCountdown(win.resetAtMs, now);
        }
      }
      if (panelUpdatedNode && panelUpdatedNode.isConnected && state.lastSuccessAt > 0) {
        panelUpdatedNode.textContent = `上次更新：${formatRelativeTime(state.lastSuccessAt, now)}`;
      }
    }

    function startPanelTick() {
      if (panelTickTimer !== null || disposed) return;
      panelTickTimer = setInterval(updatePanelDynamicText, QUOTA_PANEL_TICK_MS);
    }

    function stopDockTick() {
      if (dockTickTimer !== null) {
        clearInterval(dockTickTimer);
        dockTickTimer = null;
      }
    }

    function updateDockDynamicText(now = Date.now()) {
      if (!state.data?.fiveHour?.resetAtMs) {
        stopDockTick();
        return;
      }
      if (typeof document !== "undefined" && document.hidden) return;
      if (dockLabelNode && dockLabelNode.isConnected) {
        const compact = formatCompactSummary(state.data, now);
        if (compact) {
          dockLabelNode.textContent = state.lastError ? `${compact} !` : compact;
        }
      }
      if (dockButtonNode && dockButtonNode.isConnected) {
        dockButtonNode.setAttribute("title", buildTooltipText());
      }
    }

    function startDockTick() {
      if (dockTickTimer !== null || disposed) return;
      if (!state.data?.fiveHour?.resetAtMs) return;
      dockTickTimer = setInterval(() => updateDockDynamicText(), QUOTA_PANEL_TICK_MS);
    }

    function scheduleResetRefresh() {
      resetTimer = clearTimer(resetTimer);
      if (disposed || !state.data) return;
      const now = Date.now();
      const candidates = collectResetCandidates(state.data);
      if (candidates.length === 0) {
        state.nextResetAtMs = 0;
        return;
      }

      const expired = candidates.filter((ts) => ts <= now);
      const future = candidates.filter((ts) => ts > now);
      let target = 0;
      let delay = 0;

      if (expired.length > 0 && !state.clockSkewRetried) {
        state.clockSkewRetried = true;
        target = Math.min(...expired);
        state.nextResetAtMs = target;
        delay = QUOTA_RESET_RETRY_MS;
      } else if (future.length > 0) {
        if (expired.length === 0) state.clockSkewRetried = false;
        target = Math.min(...future);
        state.nextResetAtMs = target;
        delay = Math.min(target - now + QUOTA_RESET_BUFFER_MS, QUOTA_MAX_TIMEOUT_MS);
      } else {
        state.nextResetAtMs = Math.max(...expired);
        return;
      }

      const scheduledEpoch = state.epoch;
      resetTimer = setTimeout(() => {
        resetTimer = null;
        if (disposed || state.epoch !== scheduledEpoch) return;
        const nowTick = Date.now();
        if (target > nowTick) {
          scheduleResetRefresh();
          return;
        }
        if (typeof document !== "undefined" && document.hidden) {
          state.pendingResetRefresh = true;
          return;
        }
        state.pendingResetRefresh = false;
        refreshQuota({ force: true, reason: "reset" });
      }, delay);
    }

    async function doFetchQuota(reqEpoch) {
      const prefix = state.accountPrefix;
      const wiz = readWizData();
      if (!wiz) {
        return {
          ok: false,
          reason: "missing_wiz_data",
          message: "未读取到 WIZ_global_data.SNlM0e（请确认已登录）",
        };
      }

      const params = new URLSearchParams({
        rpcids: QUOTA_RPC_ID,
        "source-path": `${prefix}/usage`,
        bl: wiz.cfb2h,
        "f.sid": wiz.FdrFJe,
        hl: wiz.TuX5cc,
        rt: "c",
      });

      const body = new URLSearchParams({
        "f.req": JSON.stringify([[[QUOTA_RPC_ID, "[]", null, "generic"]]]),
        at: wiz.SNlM0e,
      });

      const url = `${prefix}/_/BardChatUi/data/batchexecute?${params.toString()}`;
      let res;
      try {
        res = await pageFetch(url, {
          method: "POST",
          credentials: "include",
          headers: {
            "content-type": "application/x-www-form-urlencoded;charset=utf-8",
          },
          body: body.toString(),
        });
      } catch (err) {
        return {
          ok: false,
          reason: "network_error",
          message: `请求失败：${err?.message ?? err}`,
        };
      }

      if (disposed || reqEpoch !== state.epoch) {
        return { ok: false, reason: "stale_epoch", stale: true };
      }

      if (!res || !res.ok) {
        return {
          ok: false,
          reason: "http_error",
          message: `HTTP ${res?.status ?? "error"}`,
        };
      }

      let text = "";
      try {
        text = await res.text();
      } catch (err) {
        return {
          ok: false,
          reason: "read_error",
          message: `读取响应失败：${err?.message ?? err}`,
        };
      }

      return parseBatchExecuteResponse(text, QUOTA_RPC_ID);
    }

    function refreshQuota({ force = false, reason = "auto" } = {}) {
      if (disposed) return Promise.resolve({ ok: false, reason: "disposed" });

      if (inFlightPromise && inFlightEpoch === state.epoch) {
        if (reason === "reply_complete" || reason === "reset" || reason === "visibility_reset") {
          pendingFollowUp = {
            force: Boolean(pendingFollowUp?.force || force),
            reason,
          };
        }
        return inFlightPromise;
      }

      const now = Date.now();
      const elapsed = now - state.lastFetchAt;
      if (!force && state.lastFetchAt > 0 && elapsed < QUOTA_THROTTLE_MS) {
        if (throttleTimer === null) {
          const waitMs = Math.max(50, QUOTA_THROTTLE_MS - elapsed);
          const scheduledEpoch = state.epoch;
          throttleTimer = setTimeout(() => {
            throttleTimer = null;
            if (disposed || state.epoch !== scheduledEpoch) return;
            refreshQuota({ force: true, reason: "trailing_throttle" });
          }, waitMs);
        }
        return Promise.resolve({ ok: false, throttled: true, reason });
      }

      throttleTimer = clearTimer(throttleTimer);
      const reqEpoch = state.epoch;
      state.loading = true;
      state.lastFetchAt = now;
      if (state.status === "idle") state.status = "loading";
      renderHud();

      const promise = doFetchQuota(reqEpoch)
        .then((result) => {
          if (disposed || reqEpoch !== state.epoch || result?.stale) {
            return { ok: false, reason: "stale_epoch", stale: true };
          }
          state.loading = false;
          if (result.ok) {
            state.status = "ready";
            state.data = result.data;
            state.lastError = null;
            state.lastSuccessAt = Date.now();
            state.pendingResetRefresh = false;
            scheduleResetRefresh();
          } else {
            state.status = state.data ? "ready" : "error";
            state.lastError = result.message || result.reason || "获取额度失败";
          }
          renderHud();
          return result;
        })
        .catch((err) => {
          if (disposed || reqEpoch !== state.epoch) {
            return { ok: false, reason: "stale_epoch", stale: true };
          }
          state.loading = false;
          state.status = state.data ? "ready" : "error";
          state.lastError = `异常：${err?.message ?? err}`;
          renderHud();
          return { ok: false, reason: "unexpected_error", message: state.lastError };
        })
        .finally(() => {
          if (inFlightPromise === promise) {
            inFlightPromise = null;
            inFlightEpoch = -1;
            if (!disposed && reqEpoch === state.epoch && pendingFollowUp) {
              const followUp = pendingFollowUp;
              pendingFollowUp = null;
              refreshQuota(followUp);
            }
          }
        });

      inFlightPromise = promise;
      inFlightEpoch = reqEpoch;
      return promise;
    }

    function scheduleReplyRefresh() {
      if (disposed) return;
      replyTimer = clearTimer(replyTimer);
      const scheduledEpoch = state.epoch;
      replyTimer = setTimeout(() => {
        replyTimer = null;
        if (disposed || state.epoch !== scheduledEpoch) return;
        refreshQuota({ force: false, reason: "reply_complete" });
      }, QUOTA_REPLY_DELAY_MS);
    }

    function startInitialFetch() {
      if (disposed) return;
      wizPollTimer = clearTimer(wizPollTimer);
      let attempts = 0;
      const scheduledEpoch = state.epoch;

      const step = () => {
        wizPollTimer = null;
        if (disposed || state.epoch !== scheduledEpoch) return;
        if (readWizData() || attempts >= QUOTA_WIZ_MAX_ATTEMPTS) {
          refreshQuota({ force: true, reason: "init" });
          return;
        }
        attempts += 1;
        wizPollTimer = setTimeout(step, QUOTA_WIZ_POLL_MS);
      };

      step();
    }

    function onVisibilityChange() {
      if (disposed || typeof document === "undefined" || document.hidden) return;
      const now = Date.now();
      const resetCrossed =
        state.nextResetAtMs > 0 &&
        now >= state.nextResetAtMs + QUOTA_RESET_BUFFER_MS &&
        state.lastSuccessAt < state.nextResetAtMs;
      updateDockDynamicText(now);
      if (isPanelOpen(QUOTA_PANEL_ID)) {
        updatePanelDynamicText();
      }
      if (state.pendingResetRefresh || resetCrossed) {
        state.pendingResetRefresh = false;
        refreshQuota({ force: true, reason: "visibility_reset" });
      }
    }

    function handleRouteChange(pathname) {
      if (disposed) return;
      const nextPrefix = extractAccountPrefix(pathname);
      if (nextPrefix !== state.accountPrefix) {
        state.accountPrefix = nextPrefix;
        state.epoch += 1;
        inFlightPromise = null;
        inFlightEpoch = -1;
        pendingFollowUp = null;
        replyTimer = clearTimer(replyTimer);
        throttleTimer = clearTimer(throttleTimer);
        resetTimer = clearTimer(resetTimer);
        wizPollTimer = clearTimer(wizPollTimer);
        stopDockTick();
        dockButtonNode = null;
        dockLabelNode = null;
        state.status = "idle";
        state.loading = false;
        state.data = null;
        state.lastError = null;
        state.lastFetchAt = 0;
        state.lastSuccessAt = 0;
        state.nextResetAtMs = 0;
        state.pendingResetRefresh = false;
        state.clockSkewRetried = false;
        renderHud();
        if (dom.currentRouteInfo().inApp) {
          startInitialFetch();
        }
      }
      const inApp = dom.currentRouteInfo().inApp;
      if (!inApp && isPanelOpen(QUOTA_PANEL_ID)) {
        closePanel(QUOTA_PANEL_ID);
      } else if (inApp && state.status === "idle" && !inFlightPromise && wizPollTimer === null) {
        startInitialFetch();
      }
    }

    function buildTooltipText() {
      const lines = ["Gemini 额度监控（点击展开详情）"];
      if (state.data) {
        lines.push(`套餐：${state.data.tier}`);
        if (state.data.fiveHour) {
          const w = state.data.fiveHour;
          const resetPart = w.resetAtMs
            ? `（${formatCountdown(w.resetAtMs)} · ${formatLocalResetTime(w.resetAtMs)}）`
            : "";
          lines.push(`5 小时：${w.usedPercent}%${resetPart}`);
        }
        if (state.data.weekly) {
          const w = state.data.weekly;
          const resetPart = w.resetAtMs
            ? `（${formatCountdown(w.resetAtMs)} · ${formatLocalResetTime(w.resetAtMs)}）`
            : "";
          lines.push(`周用量：${w.usedPercent}%${resetPart}`);
        }
        if (state.data.credits !== null) {
          lines.push(`AI Credits：${state.data.credits}`);
        }
        if (state.lastSuccessAt > 0) {
          lines.push(`上次更新：${formatRelativeTime(state.lastSuccessAt)}`);
        }
      } else if (state.loading) {
        lines.push("正在拉取额度…");
      }
      if (state.lastError) {
        lines.push(`错误：${state.lastError}`);
        lines.push("排查：打开 /usage 在 Network 过滤 batchexecute 核对 rpcids");
      }
      return lines.join("\n");
    }

    function renderWindowRow(label, win) {
      if (!win) return null;
      const level = getQuotaLevel(win.usedPercent);
      const countdownEl = win.resetAtMs
        ? domEl(
            "span",
            { className: "gw-quota-countdown", "data-quota-countdown": String(win.kind) },
            formatCountdown(win.resetAtMs),
          )
        : null;
      if (countdownEl) panelCountdownNodes.set(win.kind, countdownEl);

      const resetLocal = win.resetAtMs ? formatLocalResetTime(win.resetAtMs) : "";
      return domEl(
        "div",
        { className: "gw-quota-row", "data-quota-window": String(win.kind) },
        domEl(
          "div",
          { className: "gw-quota-row-head" },
          domEl("span", { className: "gw-quota-row-label" }, label),
          domEl(
            "span",
            { className: `gw-quota-pct gw-quota-${level}` },
            `${win.usedPercent}%`,
          ),
        ),
        domEl(
          "div",
          { className: "gw-quota-bar-track" },
          domEl("div", {
            className: `gw-quota-bar-fill gw-quota-fill-${level}`,
            style: `width:${win.usedPercent}%`,
            "data-percent": String(win.usedPercent),
          }),
        ),
        win.resetAtMs
          ? domEl(
              "div",
              { className: "gw-quota-reset" },
              countdownEl,
              resetLocal ? domEl("span", { className: "gw-quota-reset-abs" }, ` · ${resetLocal}`) : null,
            )
          : null,
      );
    }

    function renderQuotaPanel({ route }) {
      if (!route.inApp) {
        stopPanelTick();
        return null;
      }
      panelCountdownNodes.clear();
      panelUpdatedNode = null;
      startPanelTick();

      const usageHref = `${state.accountPrefix}/usage`;
      const bodyNodes = [];

      if (state.data) {
        const fiveRow = renderWindowRow("5 小时窗口", state.data.fiveHour);
        const weekRow = renderWindowRow("周用量窗口", state.data.weekly);
        if (fiveRow) bodyNodes.push(fiveRow);
        if (weekRow) bodyNodes.push(weekRow);
        if (state.data.credits !== null) {
          bodyNodes.push(
            domEl(
              "div",
              { className: "gw-quota-credits" },
              domEl("span", {}, "剩余 AI Credits"),
              domEl("strong", {}, String(state.data.credits)),
            ),
          );
        }
      } else if (state.loading) {
        bodyNodes.push(domEl("div", { className: "gw-meta" }, "正在拉取 Gemini 额度…"));
      } else if (!state.lastError) {
        bodyNodes.push(domEl("div", { className: "gw-meta" }, "尚未获取额度数据，可点击下方刷新。"));
      }

      if (state.lastError) {
        bodyNodes.push(
          domEl(
            "div",
            { className: "gw-quota-error" },
            domEl("div", {}, state.lastError),
            domEl(
              "div",
              { className: "gw-quota-hint" },
              `可打开 ${usageHref} 在 Network 面板过滤 batchexecute 核对 rpcids（当前：${QUOTA_RPC_ID}）`,
            ),
          ),
        );
      }

      const updatedText =
        state.lastSuccessAt > 0
          ? `上次更新：${formatRelativeTime(state.lastSuccessAt)}`
          : state.loading
            ? "更新中…"
            : "尚未更新";
      panelUpdatedNode = domEl(
        "span",
        { className: "gw-quota-updated", "data-quota-updated": "1" },
        updatedText,
      );

      return domEl(
        "div",
        { className: "gw-card gw-quota-card" },
        domEl(
          "div",
          { className: "gw-head" },
          domEl(
            "span",
            { className: "gw-quota-title" },
            "Gemini 额度",
            state.data?.tier
              ? domEl("span", { className: "gw-quota-tier" }, state.data.tier)
              : null,
          ),
          domEl(
            "button",
            {
              type: "button",
              className: "gw-close",
              title: "关闭",
              "aria-label": "关闭",
              onClick: () => closePanel(QUOTA_PANEL_ID),
            },
            "×",
          ),
        ),
        domEl("div", { className: "gw-quota-body" }, bodyNodes),
        domEl(
          "div",
          { className: "gw-quota-foot" },
          panelUpdatedNode,
          domEl(
            "div",
            { className: "gw-quota-foot-actions" },
            domEl(
              "button",
              {
                type: "button",
                className: "gw-btn",
                disabled: state.loading,
                onClick: () => refreshQuota({ force: true, reason: "manual" }),
              },
              state.loading ? "刷新中…" : "刷新",
            ),
            domEl(
              "a",
              {
                className: "gw-btn gw-quota-link",
                href: usageHref,
                target: "_blank",
                rel: "noopener noreferrer",
              },
              "打开 /usage",
            ),
          ),
        ),
      );
    }

    function renderDockButton() {
      const compact = formatCompactSummary(state.data);
      let label;
      let levelClass;
      if (compact) {
        const level = getQuotaLevel(highestPercent(state.data));
        levelClass = `gw-quota-${level}`;
        label = state.lastError ? `${compact} !` : compact;
      } else if (state.loading) {
        levelClass = "gw-quota-muted";
        label = "Quota …";
      } else {
        levelClass = "gw-quota-muted";
        label = "Quota --";
      }

      const labelEl = domEl("span", { className: "gw-quota-label" }, label);
      const btn = domEl(
        "button",
        {
          type: "button",
          className: `gw-dock-btn gw-quota-dock ${levelClass}`,
          title: buildTooltipText(),
          "aria-expanded": isPanelOpen(QUOTA_PANEL_ID) ? "true" : "false",
          onClick: () => togglePanel(QUOTA_PANEL_ID),
        },
        domEl("span", { className: "gw-quota-dot", "aria-hidden": "true" }),
        labelEl,
      );
      dockButtonNode = btn;
      dockLabelNode = labelEl;
      if (state.data?.fiveHour?.resetAtMs) {
        startDockTick();
      } else {
        stopDockTick();
      }
      return btn;
    }

    registerPanel(QUOTA_PANEL_ID, renderQuotaPanel, {
      onClose: () => stopPanelTick(),
    });

    registerDockItem({
      id: "quota",
      order: 70,
      type: "button",
      getStatusText: () => formatCompactSummary(state.data),
      render: renderDockButton,
    });

    // 同步回调：只排延迟定时器，不阻塞其他 onReplyComplete 钩子
    const unsubReply = onReplyComplete(() => {
      scheduleReplyRefresh();
    });

    const unsubRoute = onRouteChange((pathname) => {
      handleRouteChange(pathname);
    });

    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    function dispose() {
      disposed = true;
      pendingFollowUp = null;
      replyTimer = clearTimer(replyTimer);
      throttleTimer = clearTimer(throttleTimer);
      resetTimer = clearTimer(resetTimer);
      wizPollTimer = clearTimer(wizPollTimer);
      stopPanelTick();
      stopDockTick();
      dockButtonNode = null;
      dockLabelNode = null;
      unsubReply?.();
      unsubRoute?.();
      if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    }

    return {
      init() {
        if (dom.currentRouteInfo().inApp) {
          startInitialFetch();
        }
      },
      testHooks: {
        QUOTA_RPC_ID,
        extractAccountPrefix,
        parseBatchExecuteResponse,
        getQuotaLevel,
        formatCountdown,
        formatCompactCountdown,
        formatResetClock,
        formatCompactSummary,
        formatLocalResetTime,
        refreshQuota,
        startInitialQuotaFetch: startInitialFetch,
        getQuotaState: () => ({ ...state }),
        disposeQuota: dispose,
      },
    };
  },
};
