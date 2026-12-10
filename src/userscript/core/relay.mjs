export const RELAY = "http://127.0.0.1:8710";
export const TOKEN_HEADER = "X-Gemini-Watch-Token";

let currentVersion = "1.0.0";
let relayToken;
let relayTokenPromise = null;

export function setVersion(version) {
  if (version) currentVersion = String(version);
}

export function getVersion() {
  return currentVersion;
}

export function resetRelayToken() {
  relayToken = undefined;
  relayTokenPromise = null;
}

export function request(method, path, body, token, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error("本机 relay 无法连接"));
    const headers = {};
    if (token) headers[TOKEN_HEADER] = token;
    if (body) headers["Content-Type"] = "application/json";
    GM_xmlhttpRequest({
      method,
      url: RELAY + path,
      timeout: timeoutMs,
      headers,
      data: body ? JSON.stringify(body) : undefined,
      onload: ({ status, responseText }) => {
        let result;
        try {
          result = JSON.parse(responseText);
        } catch (error) {
          reject(new Error("本机 relay 返回了非 JSON 响应", { cause: error }));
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

export async function ensureRelayToken() {
  if (relayToken) return relayToken;
  if (!relayTokenPromise) {
    relayTokenPromise = request("GET", "/api/token")
      .then(({ result }) => {
        if (!result?.ok || !result.token) throw new Error("未取得本机 relay token");
        relayToken = result.token;
        return relayToken;
      })
      .finally(() => {
        relayTokenPromise = null;
      });
  }
  return relayTokenPromise;
}

export async function relayRequest(method, path, payload = null, timeoutMs = 8000) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await ensureRelayToken();
    const { status, result } = await request(method, path, payload, token, timeoutMs);
    if (status === 401) {
      if (relayToken === token) relayToken = undefined;
      continue;
    }
    return { status, ...result };
  }
  throw new Error("本机 relay 拒绝了 token");
}

export function relayPost(path, payload, timeoutMs = 8000) {
  return relayRequest("POST", path, payload, timeoutMs);
}

export function relayGet(path, timeoutMs = 8000) {
  return relayRequest("GET", path, null, timeoutMs);
}

export function relayDelete(path, payload = null, timeoutMs = 8000) {
  return relayRequest("DELETE", path, payload, timeoutMs);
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

export function requestBinary(method, path, body, token, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error("本机 relay 无法连接"));
    const headers = {};
    if (token) headers[TOKEN_HEADER] = token;
    if (body) headers["Content-Type"] = "application/json";
    GM_xmlhttpRequest({
      method,
      url: RELAY + path,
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

export async function relayPostBinary(path, payload, timeoutMs = 60000) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await ensureRelayToken();
    const res = await requestBinary("POST", path, payload, token, timeoutMs);
    if (res.status === 401) {
      if (relayToken === token) relayToken = undefined;
      continue;
    }
    return res;
  }
  throw new Error("本机 relay 拒绝了 token");
}

export async function deliverReply(payload) {
  const result = await relayPost("/api/replies", payload);
  if (!result.ok) {
    throw new Error(result.code ?? result.error ?? result.ack ?? `HTTP ${result.status}`);
  }
  console.info("[gemini-watch] delivered", { chars: result.chars, silent: result.silent, hooks: result.hooks ?? {} });
  return result;
}

export function reportDiag(event, detail) {
  return relayPost("/api/diag", {
    event,
    detail: detail ?? null,
    url: location.href,
    version: currentVersion,
    client: "gemini-watch",
  }).catch(() => {});
}

export function sendHello(modules = []) {
  return relayPost("/api/hello", {
    client: "gemini-watch",
    version: currentVersion,
    url: location.href,
    modules,
  }).catch(() => {});
}
