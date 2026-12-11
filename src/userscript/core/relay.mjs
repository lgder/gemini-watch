import { onStorage } from "./storage.mjs";

export const RELAY_HOST = "127.0.0.1";
export const DEFAULT_RELAY_PORT = 8710;
export const RELAY = `http://${RELAY_HOST}:${DEFAULT_RELAY_PORT}`;
export const TOKEN_HEADER = "X-Gemini-Watch-Token";
export const BACKENDS_STORAGE_KEY = "gemini_watch_backends";
export const CONV_BACKENDS_STORAGE_KEY = "gemini_watch_conv_backends";

const MAX_CONV_BINDINGS = 200;
const MAX_BACKEND_NAME_LEN = 40;

let currentVersion = "1.0.0";
let currentConversationId = "";
let draftPort = null;

const tokenByPort = new Map();
const tokenPromiseByPort = new Map();
const healthByPort = new Map();
const probeSeqByPort = new Map();
const backendChangeListeners = new Set();

function invalidatePortCaches(port) {
  tokenByPort.delete(port);
  tokenPromiseByPort.delete(port);
  healthByPort.delete(port);
  probeSeqByPort.set(port, (probeSeqByPort.get(port) ?? 0) + 1);
}

export function normalizePort(value) {
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 1 || value > 65535) return null;
    return value;
  }
  const str = String(value ?? "").trim();
  if (!/^\d{1,5}$/.test(str)) return null;
  const n = Number(str);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  return n;
}

export function normalizeBackendName(value) {
  return String(value ?? "")
    .trim()
    .slice(0, MAX_BACKEND_NAME_LEN);
}

export function relayUrlForPort(port = activePort) {
  const p = normalizePort(port) ?? DEFAULT_RELAY_PORT;
  return `http://${RELAY_HOST}:${p}`;
}

function defaultBackendsConfig() {
  return {
    defaultPort: DEFAULT_RELAY_PORT,
    items: [{ port: DEFAULT_RELAY_PORT, name: "" }],
  };
}

function sanitizeBackendsConfig(raw) {
  if (!raw || typeof raw !== "object") return defaultBackendsConfig();
  const seen = new Set();
  const items = [];
  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  for (const entry of rawItems) {
    const port = normalizePort(entry?.port);
    if (!port || seen.has(port)) continue;
    seen.add(port);
    items.push({
      port,
      name: normalizeBackendName(entry?.name),
    });
  }
  if (items.length === 0) return defaultBackendsConfig();
  const rawDefault = normalizePort(raw.defaultPort);
  const defaultPort = rawDefault && seen.has(rawDefault) ? rawDefault : items[0].port;
  return { defaultPort, items };
}

function readBackendsConfig() {
  try {
    const raw = localStorage.getItem(BACKENDS_STORAGE_KEY);
    if (!raw) return defaultBackendsConfig();
    return sanitizeBackendsConfig(JSON.parse(raw));
  } catch {
    return defaultBackendsConfig();
  }
}

function writeBackendsConfig(cfg) {
  try {
    localStorage.setItem(BACKENDS_STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    /* 忽略 storage 限制 */
  }
}

function sanitizeConvBindings(raw, validPorts) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const entries = [];
  for (const [convId, val] of Object.entries(raw)) {
    if (!convId || typeof convId !== "string") continue;
    let port = null;
    let ts = 0;
    if (typeof val === "number" || typeof val === "string") {
      port = normalizePort(val);
    } else if (val && typeof val === "object") {
      port = normalizePort(val.port);
      ts = Number.isFinite(Number(val.ts)) ? Number(val.ts) : 0;
    }
    if (!port) continue;
    if (validPorts && !validPorts.has(port)) continue;
    entries.push([convId, { port, ts }]);
  }
  if (entries.length > MAX_CONV_BINDINGS) {
    entries.sort((a, b) => b[1].ts - a[1].ts);
    entries.length = MAX_CONV_BINDINGS;
  }
  const out = {};
  for (const [convId, record] of entries) {
    out[convId] = record;
  }
  return out;
}

function readConvBindings(validPorts) {
  try {
    const raw = localStorage.getItem(CONV_BACKENDS_STORAGE_KEY);
    if (!raw) return {};
    return sanitizeConvBindings(JSON.parse(raw), validPorts);
  } catch {
    return {};
  }
}

function writeConvBindings(bindings) {
  const validPorts = new Set(backendsConfig.items.map((item) => item.port));
  const cleaned = sanitizeConvBindings(bindings, validPorts);
  try {
    localStorage.setItem(CONV_BACKENDS_STORAGE_KEY, JSON.stringify(cleaned));
  } catch {
    /* 忽略 storage 限制 */
  }
  return cleaned;
}

let backendsConfig = readBackendsConfig();
let convBindings = readConvBindings(new Set(backendsConfig.items.map((item) => item.port)));
let activePort = backendsConfig.defaultPort;

function hasConfiguredPort(port) {
  return backendsConfig.items.some((item) => item.port === port);
}

function resolveActivePort() {
  if (currentConversationId) {
    const bound = convBindings[currentConversationId]?.port;
    if (bound && hasConfiguredPort(bound)) return bound;
  } else if (draftPort && hasConfiguredPort(draftPort)) {
    return draftPort;
  }
  return backendsConfig.defaultPort;
}

function notifyBackendChange(detail) {
  for (const fn of backendChangeListeners) {
    try {
      fn(detail);
    } catch (err) {
      console.warn("[gemini-watch] backend change listener error", err);
    }
  }
}

export function onBackendChange(fn) {
  if (typeof fn !== "function") return () => {};
  backendChangeListeners.add(fn);
  return () => backendChangeListeners.delete(fn);
}

export function reloadBackendsFromStorage() {
  const prevPort = activePort;
  backendsConfig = readBackendsConfig();
  const validPorts = new Set(backendsConfig.items.map((item) => item.port));
  convBindings = readConvBindings(validPorts);
  if (draftPort && !validPorts.has(draftPort)) draftPort = null;
  for (const map of [tokenByPort, tokenPromiseByPort, healthByPort, probeSeqByPort]) {
    for (const port of map.keys()) {
      if (!validPorts.has(port)) map.delete(port);
    }
  }
  activePort = resolveActivePort();
  notifyBackendChange({
    reason: "storage",
    prevPort,
    nextPort: activePort,
    conversationId: currentConversationId,
  });
}

onStorage(BACKENDS_STORAGE_KEY, () => reloadBackendsFromStorage());
onStorage(CONV_BACKENDS_STORAGE_KEY, () => reloadBackendsFromStorage());

export function getActivePort() {
  return activePort;
}

export function getActiveRelayUrl() {
  return relayUrlForPort(activePort);
}

export function isMultiBackendActive() {
  return backendsConfig.items.length > 1 || activePort !== DEFAULT_RELAY_PORT;
}

export function formatBackendDisplayName(item, health = null) {
  if (!item) return "";
  if (item.name) return item.name;
  if (health?.label) return health.label;
  if (health?.hostname) return health.hostname;
  return "";
}

export function formatBackendShortLabel(item, health = null) {
  if (!item) return String(DEFAULT_RELAY_PORT);
  const displayName = formatBackendDisplayName(item, health);
  if (!displayName) return String(item.port);
  return `${displayName}:${item.port}`;
}

export function getActiveBackend() {
  const item =
    backendsConfig.items.find((entry) => entry.port === activePort) ?? backendsConfig.items[0];
  const port = item?.port ?? DEFAULT_RELAY_PORT;
  const health = healthByPort.get(port) ?? null;
  const boundPort = currentConversationId ? (convBindings[currentConversationId]?.port ?? null) : draftPort;
  const displayName = formatBackendDisplayName(item, health);
  return {
    port,
    name: item?.name ?? "",
    isDefault: port === backendsConfig.defaultPort,
    isBoundToConversation: Boolean(boundPort && boundPort === port),
    conversationId: currentConversationId,
    health,
    displayName,
    shortLabel: formatBackendShortLabel(item, health),
  };
}

export function getBackendsState() {
  const boundPort = currentConversationId ? (convBindings[currentConversationId]?.port ?? null) : null;
  return {
    defaultPort: backendsConfig.defaultPort,
    activePort,
    conversationId: currentConversationId,
    boundPort,
    draftPort,
    items: backendsConfig.items.map((item) => {
      const health = healthByPort.get(item.port) ?? null;
      return {
        port: item.port,
        name: item.name,
        isDefault: item.port === backendsConfig.defaultPort,
        isActive: item.port === activePort,
        health,
        displayName: formatBackendDisplayName(item, health),
        shortLabel: formatBackendShortLabel(item, health),
      };
    }),
  };
}

export function clearDraftPort() {
  if (draftPort === null) return;
  const prevPort = activePort;
  draftPort = null;
  activePort = resolveActivePort();
  if (activePort !== prevPort) {
    notifyBackendChange({
      reason: "unbind",
      prevPort,
      nextPort: activePort,
      conversationId: currentConversationId,
    });
  }
}

export function syncConversationRoute(conversationId = "") {
  const prevConv = currentConversationId;
  const nextConv = String(conversationId ?? "");
  const prevPort = activePort;

  if (!prevConv && nextConv && draftPort !== null) {
    if (!convBindings[nextConv] && hasConfiguredPort(draftPort)) {
      convBindings[nextConv] = { port: draftPort, ts: Date.now() };
      convBindings = writeConvBindings(convBindings);
    }
    draftPort = null;
  } else if (prevConv && !nextConv) {
    draftPort = null;
  }

  currentConversationId = nextConv;
  activePort = resolveActivePort();

  if (activePort !== prevPort) {
    notifyBackendChange({
      reason: "route",
      prevPort,
      nextPort: activePort,
      conversationId: nextConv,
    });
  }
  return activePort;
}

export function selectBackendForCurrentConversation(port) {
  const p = normalizePort(port);
  if (!p || !hasConfiguredPort(p)) {
    return { ok: false, error: "backend_not_found" };
  }
  const prevPort = activePort;
  if (currentConversationId) {
    convBindings[currentConversationId] = { port: p, ts: Date.now() };
    convBindings = writeConvBindings(convBindings);
  } else {
    draftPort = p;
  }
  activePort = resolveActivePort();
  notifyBackendChange({
    reason: "select",
    prevPort,
    nextPort: activePort,
    conversationId: currentConversationId,
  });
  return { ok: true, port: activePort };
}

export function clearCurrentConversationBinding() {
  const prevPort = activePort;
  if (currentConversationId) {
    delete convBindings[currentConversationId];
    convBindings = writeConvBindings(convBindings);
  } else {
    draftPort = null;
  }
  activePort = resolveActivePort();
  notifyBackendChange({
    reason: "unbind",
    prevPort,
    nextPort: activePort,
    conversationId: currentConversationId,
  });
  return { ok: true, port: activePort };
}

export function setDefaultBackend(port) {
  const p = normalizePort(port);
  if (!p || !hasConfiguredPort(p)) {
    return { ok: false, error: "backend_not_found" };
  }
  const prevPort = activePort;
  backendsConfig = {
    ...backendsConfig,
    defaultPort: p,
  };
  writeBackendsConfig(backendsConfig);
  activePort = resolveActivePort();
  notifyBackendChange({
    reason: "default",
    prevPort,
    nextPort: activePort,
    conversationId: currentConversationId,
  });
  return { ok: true, port: p, activePort };
}

export function upsertBackend({ port, name = "", originalPort = null } = {}) {
  const p = normalizePort(port);
  if (!p) return { ok: false, error: "invalid_port" };
  const cleanName = normalizeBackendName(name);
  const prevPort = activePort;

  if (originalPort !== null && originalPort !== undefined) {
    const origP = normalizePort(originalPort);
    const idx = backendsConfig.items.findIndex((item) => item.port === origP);
    if (idx < 0) return { ok: false, error: "not_found" };
    if (p !== origP && hasConfiguredPort(p)) {
      return { ok: false, error: "duplicate_port" };
    }
    const nextItems = backendsConfig.items.map((item, i) =>
      i === idx ? { port: p, name: cleanName } : item,
    );
    const nextDefault = backendsConfig.defaultPort === origP ? p : backendsConfig.defaultPort;
    backendsConfig = { defaultPort: nextDefault, items: nextItems };
    writeBackendsConfig(backendsConfig);

    if (p !== origP) {
      let bindingsChanged = false;
      for (const record of Object.values(convBindings)) {
        if (record.port === origP) {
          record.port = p;
          bindingsChanged = true;
        }
      }
      if (bindingsChanged) convBindings = writeConvBindings(convBindings);
      if (draftPort === origP) draftPort = p;
      invalidatePortCaches(origP);
    }
  } else {
    if (hasConfiguredPort(p)) {
      return { ok: false, error: "duplicate_port" };
    }
    backendsConfig = {
      ...backendsConfig,
      items: [...backendsConfig.items, { port: p, name: cleanName }],
    };
    writeBackendsConfig(backendsConfig);
  }

  activePort = resolveActivePort();
  notifyBackendChange({
    reason: "config",
    prevPort,
    nextPort: activePort,
    conversationId: currentConversationId,
  });
  return { ok: true, port: p };
}

export function removeBackend(port) {
  const p = normalizePort(port);
  if (!p || !hasConfiguredPort(p)) {
    return { ok: false, error: "not_found" };
  }
  if (backendsConfig.items.length <= 1) {
    return { ok: false, error: "last_backend" };
  }
  const prevPort = activePort;
  const nextItems = backendsConfig.items.filter((item) => item.port !== p);
  const nextDefault =
    backendsConfig.defaultPort === p ? nextItems[0].port : backendsConfig.defaultPort;
  backendsConfig = { defaultPort: nextDefault, items: nextItems };
  writeBackendsConfig(backendsConfig);

  let bindingsChanged = false;
  for (const [convId, record] of Object.entries(convBindings)) {
    if (record.port === p) {
      delete convBindings[convId];
      bindingsChanged = true;
    }
  }
  if (bindingsChanged) convBindings = writeConvBindings(convBindings);
  if (draftPort === p) draftPort = null;
  invalidatePortCaches(p);

  activePort = resolveActivePort();
  notifyBackendChange({
    reason: "config",
    prevPort,
    nextPort: activePort,
    conversationId: currentConversationId,
  });
  return { ok: true, port: p, activePort };
}

export function setVersion(version) {
  if (version) currentVersion = String(version);
}

export function getVersion() {
  return currentVersion;
}

export function resetRelayToken(port = null) {
  if (port !== null && port !== undefined) {
    const p = normalizePort(port);
    if (p) {
      tokenByPort.delete(p);
      tokenPromiseByPort.delete(p);
    }
    return;
  }
  tokenByPort.clear();
  tokenPromiseByPort.clear();
}

export function request(method, path, body, token, timeoutMs = 8000, port = activePort) {
  const targetPort = normalizePort(port) ?? activePort;
  const baseUrl = relayUrlForPort(targetPort);
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error(`本机 relay (:${targetPort}) 无法连接`));
    const headers = {};
    if (token) headers[TOKEN_HEADER] = token;
    if (body) headers["Content-Type"] = "application/json";
    GM_xmlhttpRequest({
      method,
      url: baseUrl + path,
      timeout: timeoutMs,
      headers,
      data: body ? JSON.stringify(body) : undefined,
      onload: ({ status, responseText }) => {
        let result;
        try {
          result = JSON.parse(responseText);
        } catch (error) {
          reject(new Error(`本机 relay (:${targetPort}) 返回了非 JSON 响应`, { cause: error }));
          return;
        }
        resolve({ status, result });
      },
      onerror: fail,
      ontimeout: fail,
      onabort: fail,
    });
  });
}

export async function probeBackendHealth(port = activePort, { timeoutMs = 2500, notify = true } = {}) {
  const p = normalizePort(port);
  if (!p) {
    return { ok: false, port: null, status: "offline", error: "invalid_port" };
  }
  const seq = (probeSeqByPort.get(p) ?? 0) + 1;
  probeSeqByPort.set(p, seq);
  const commit = (record) => {
    if (probeSeqByPort.get(p) !== seq || !hasConfiguredPort(p)) return false;
    healthByPort.set(p, record);
    if (notify) {
      notifyBackendChange({
        reason: "health",
        prevPort: activePort,
        nextPort: activePort,
        conversationId: currentConversationId,
        port: p,
      });
    }
    return true;
  };
  try {
    const { status, result } = await request("GET", "/health", null, null, timeoutMs, p);
    if (status === 200 && result?.ok) {
      const record = {
        port: p,
        status: "online",
        hostname: typeof result.hostname === "string" && result.hostname.trim() ? result.hostname.trim() : null,
        platform: typeof result.platform === "string" && result.platform.trim() ? result.platform.trim() : null,
        label: typeof result.label === "string" && result.label.trim() ? result.label.trim() : null,
        remotePort: normalizePort(result.port) ?? p,
        checkedAt: Date.now(),
        error: null,
      };
      commit(record);
      return { ok: true, ...record };
    }
    const record = {
      port: p,
      status: "offline",
      hostname: null,
      platform: null,
      label: null,
      remotePort: null,
      checkedAt: Date.now(),
      error: result?.error || `HTTP ${status}`,
    };
    commit(record);
    return { ok: false, ...record };
  } catch (err) {
    const record = {
      port: p,
      status: "offline",
      hostname: null,
      platform: null,
      label: null,
      remotePort: null,
      checkedAt: Date.now(),
      error: err?.message ?? "unreachable",
    };
    commit(record);
    return { ok: false, ...record };
  }
}

export async function probeAllBackends({ timeoutMs = 2500 } = {}) {
  const ports = backendsConfig.items.map((item) => item.port);
  const results = await Promise.all(
    ports.map((p) => probeBackendHealth(p, { timeoutMs, notify: false })),
  );
  notifyBackendChange({
    reason: "health",
    prevPort: activePort,
    nextPort: activePort,
    conversationId: currentConversationId,
  });
  return results;
}

export async function ensureRelayToken(port = activePort) {
  const targetPort = normalizePort(port) ?? activePort;
  const cached = tokenByPort.get(targetPort);
  if (cached) return cached;
  let pending = tokenPromiseByPort.get(targetPort);
  if (!pending) {
    pending = request("GET", "/api/token", null, null, 8000, targetPort)
      .then(({ result }) => {
        if (!result?.ok || !result.token) {
          throw new Error(`未取得本机 relay (:${targetPort}) token`);
        }
        if (tokenPromiseByPort.get(targetPort) === pending && hasConfiguredPort(targetPort)) {
          tokenByPort.set(targetPort, result.token);
        }
        return result.token;
      })
      .finally(() => {
        if (tokenPromiseByPort.get(targetPort) === pending) {
          tokenPromiseByPort.delete(targetPort);
        }
      });
    tokenPromiseByPort.set(targetPort, pending);
  }
  return pending;
}

export async function relayRequest(
  method,
  path,
  payload = null,
  timeoutMs = 8000,
  port = activePort,
) {
  const targetPort = normalizePort(port) ?? activePort;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await ensureRelayToken(targetPort);
    const { status, result } = await request(method, path, payload, token, timeoutMs, targetPort);
    if (status === 401) {
      if (tokenByPort.get(targetPort) === token) tokenByPort.delete(targetPort);
      continue;
    }
    return { status, ...result };
  }
  throw new Error(`本机 relay (:${targetPort}) 拒绝了 token`);
}

export function relayPost(path, payload, timeoutMs = 8000, port = activePort) {
  return relayRequest("POST", path, payload, timeoutMs, port);
}

export function relayGet(path, timeoutMs = 8000, port = activePort) {
  return relayRequest("GET", path, null, timeoutMs, port);
}

export function relayDelete(path, payload = null, timeoutMs = 8000, port = activePort) {
  return relayRequest("DELETE", path, payload, timeoutMs, port);
}

export function parseResponseHeaders(raw) {
  const map = {};
  for (const line of String(raw ?? "").split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (key) map[key] = val;
  }
  return map;
}

export function decodeBufferText(buf) {
  if (typeof buf === "string") return buf;
  if (!buf) return "";
  try {
    return new TextDecoder("utf-8").decode(buf);
  } catch {
    return "";
  }
}

export function requestBinary(method, path, body, token, timeoutMs = 60000, port = activePort) {
  const targetPort = normalizePort(port) ?? activePort;
  const baseUrl = relayUrlForPort(targetPort);
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error(`本机 relay (:${targetPort}) 无法连接`));
    const headers = {};
    if (token) headers[TOKEN_HEADER] = token;
    if (body) headers["Content-Type"] = "application/json";
    GM_xmlhttpRequest({
      method,
      url: baseUrl + path,
      timeout: timeoutMs,
      headers,
      data: body ? JSON.stringify(body) : undefined,
      responseType: "arraybuffer",
      onload: ({ status, response, responseText, responseHeaders }) => {
        const respHeaders = parseResponseHeaders(responseHeaders);
        const contentType = respHeaders["content-type"] || "";
        if (status === 200 && /application\/(?:zip|octet-stream)/i.test(contentType)) {
          resolve({ status, ok: true, buffer: response, headers: respHeaders });
          return;
        }
        const rawText = responseText || decodeBufferText(response);
        let parsed = null;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          parsed = null;
        }
        if (parsed && typeof parsed === "object") {
          resolve({ status, ...parsed, headers: respHeaders });
        } else {
          resolve({ status, ok: false, error: `HTTP ${status}`, headers: respHeaders });
        }
      },
      onerror: fail,
      ontimeout: fail,
      onabort: fail,
    });
  });
}

export async function relayPostBinary(path, payload, timeoutMs = 60000, port = activePort) {
  const targetPort = normalizePort(port) ?? activePort;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await ensureRelayToken(targetPort);
    const res = await requestBinary("POST", path, payload, token, timeoutMs, targetPort);
    if (res.status === 401) {
      if (tokenByPort.get(targetPort) === token) tokenByPort.delete(targetPort);
      continue;
    }
    return res;
  }
  throw new Error(`本机 relay (:${targetPort}) 拒绝了 token`);
}

export async function deliverReply(payload, port = activePort) {
  const result = await relayPost("/api/replies", payload, 8000, port);
  if (!result.ok) {
    throw new Error(result.code ?? result.error ?? result.ack ?? `HTTP ${result.status}`);
  }
  console.info("[gemini-watch] delivered", { chars: result.chars, silent: result.silent, hooks: result.hooks ?? {} });
  return result;
}

export function reportDiag(event, detail, port = activePort) {
  return relayPost(
    "/api/diag",
    {
      event,
      detail: detail ?? null,
      url: location.href,
      version: currentVersion,
      client: "gemini-watch",
    },
    8000,
    port,
  ).catch(() => {});
}

export function sendHello(modules = [], port = activePort) {
  return relayPost(
    "/api/hello",
    {
      client: "gemini-watch",
      version: currentVersion,
      url: location.href,
      modules,
    },
    8000,
    port,
  ).catch(() => {});
}
