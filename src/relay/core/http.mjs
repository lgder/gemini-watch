import fs from "node:fs";
import os from "node:os";
import { DEFAULT_MAX_BODY_BYTES, errorCode } from "./config.mjs";
import { appendJsonl, tokenMatches } from "./storage.mjs";

const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/;

/**
 * 不发送任何 CORS 头：用户脚本走 GM_xmlhttpRequest（不受同源策略限制），
 * 普通网页因此读不到 /api/token、/health 等响应。
 */
export function sendJSON(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

export function readBody(req, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("body_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export async function readJsonBody(req, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  let raw;
  try {
    raw = await readBody(req, maxBytes);
  } catch (err) {
    return {
      ok: false,
      status: err?.message === "body_too_large" ? 413 : 400,
      error: err?.message === "body_too_large" ? "body_too_large" : "read_failed",
    };
  }
  try {
    return { ok: true, body: JSON.parse(raw) };
  } catch {
    return { ok: false, status: 400, error: "bad_json" };
  }
}

export function isValidLoopbackHost(hostHeader) {
  return LOOPBACK_HOST_RE.test(String(hostHeader ?? ""));
}

export function createRouter({
  config,
  getToken,
  log,
  getHealthExtras,
  getCoreReplyStats,
  getLoadedModules,
}) {
  const startedAt = Date.now();
  const routes = [];
  let lastHello = null;
  let lastDiag = null;
  let inFlight = 0;
  const idleWaiters = [];

  function notifyIdle() {
    if (inFlight !== 0 || idleWaiters.length === 0) return;
    const waiters = idleWaiters.splice(0, idleWaiters.length);
    for (const resolve of waiters) resolve();
  }

  function waitForIdle(timeoutMs = 5000) {
    if (inFlight === 0) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      idleWaiters.push(done);
    });
  }

  function addRoute(method, pathPattern, handler, { auth = true } = {}) {
    const upperMethod = String(method || "GET").toUpperCase();
    const isRegex = pathPattern instanceof RegExp;
    routes.push({
      method: upperMethod,
      path: pathPattern,
      isRegex,
      handler,
      auth: auth !== false,
    });
  }

  // 注册核心内置路由
  addRoute(
    "GET",
    "/api/token",
    (req, res) => {
      sendJSON(res, 200, { ok: true, token: getToken() });
    },
    { auth: false },
  );

  addRoute(
    "GET",
    "/gemini-watch.user.js",
    (req, res) => {
      let source;
      try {
        source = fs.readFileSync(config.userscriptPath);
      } catch (err) {
        sendJSON(res, err?.code === "ENOENT" ? 404 : 500, {
          ok: false,
          error: "userscript_missing",
          detail: errorCode(err),
        });
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(source);
    },
    { auth: false },
  );

  addRoute(
    "POST",
    "/api/hello",
    async (req, res) => {
      const parsed = await readJsonBody(req, config.maxBodyBytes);
      if (!parsed.ok) {
        sendJSON(res, parsed.status, { ok: false, error: parsed.error });
        return;
      }
      const body = parsed.body;
      lastHello = {
        at: new Date().toISOString(),
        client: typeof body?.client === "string" ? body.client.slice(0, 64) : null,
        url: typeof body?.url === "string" ? body.url : "",
        version: typeof body?.version === "string" ? body.version : null,
        modules: Array.isArray(body?.modules)
          ? body.modules.filter((m) => typeof m === "string").slice(0, 32)
          : [],
      };
      log("userscript_attached", { url: lastHello.url, version: lastHello.version });
      sendJSON(res, 200, { ok: true, state_dir: config.stateDir });
    },
    { auth: false },
  );

  addRoute(
    "POST",
    "/api/diag",
    async (req, res) => {
      const parsed = await readJsonBody(req, config.maxBodyBytes);
      if (!parsed.ok) {
        sendJSON(res, parsed.status, { ok: false, error: parsed.error });
        return;
      }
      const body = parsed.body;
      const record = {
        received_at: new Date().toISOString(),
        event: typeof body?.event === "string" ? body.event.slice(0, 64) : "unknown",
        url: typeof body?.url === "string" ? body.url.slice(0, 512) : "",
        version: typeof body?.version === "string" ? body.version.slice(0, 32) : null,
        client: typeof body?.client === "string" ? body.client.slice(0, 64) : null,
        detail: JSON.stringify(body?.detail ?? null).slice(0, config.diagMaxDetailChars),
      };
      try {
        await appendJsonl(config.diagJsonlPath, record);
      } catch (err) {
        log("diag_jsonl_append_failed", { error: errorCode(err) });
      }
      lastDiag = {
        at: record.received_at,
        event: record.event,
        url: record.url,
        detail: record.detail,
      };
      log("diag", { event: record.event, version: record.version });
      sendJSON(res, 200, { ok: true, jsonl: config.diagJsonlPath });
    },
    { auth: true },
  );

  addRoute(
    "GET",
    "/health",
    (req, res) => {
      const replyStats = getCoreReplyStats ? getCoreReplyStats() : { received: 0, lastReply: null };
      const extras = getHealthExtras ? getHealthExtras() : {};
      sendJSON(res, 200, {
        ok: true,
        pid: process.pid,
        uptime_s: Math.round((Date.now() - startedAt) / 1000),
        port: config.port,
        hostname: os.hostname(),
        platform: config.platform || process.platform,
        label: config.label ?? null,
        state_dir: config.stateDir,
        userscript: config.userscriptPath,
        replies_jsonl: config.repliesJsonlPath,
        diag_jsonl: config.diagJsonlPath,
        received: replyStats.received,
        last_reply: replyStats.lastReply,
        last_hello: lastHello,
        last_diag: lastDiag,
        modules: getLoadedModules ? getLoadedModules() : [],
        ...extras,
      });
    },
    { auth: false },
  );

  addRoute(
    "GET",
    "/",
    (req, res) => {
      const base = `http://${config.host}:${config.port}`;
      const lines = [
        "gemini-watch relay",
        "",
        ...(config.label ? [`label:       ${config.label}`] : []),
        `health:      ${base}/health`,
        `userscript:  ${base}/gemini-watch.user.js`,
        `token:       ${base}/api/token`,
        `replies:     ${base}/api/replies (需 X-Gemini-Watch-Token)`,
        `diag:        ${base}/api/diag (需 X-Gemini-Watch-Token)`,
        `state dir:   ${config.stateDir}`,
        `modules:     ${(getLoadedModules ? getLoadedModules() : []).join(", ") || "(none)"}`,
        "",
      ];
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(lines.join("\n"));
    },
    { auth: false },
  );

  async function handleRequest(req, res) {
    inFlight += 1;
    try {
      if (!isValidLoopbackHost(req.headers.host)) {
        sendJSON(res, 403, { ok: false, error: "invalid_host" });
        return;
      }

      if (req.method === "OPTIONS") {
        // 不发 CORS 头：跨源预检注定失败，自定义头（token）只有 GM_xmlhttpRequest 能带。
        res.writeHead(204);
        res.end();
        return;
      }

      const url = new URL(req.url ?? "/", `http://${config.host}:${config.port}`);
      const pathname = url.pathname;
      const method = String(req.method || "GET").toUpperCase();

      for (const route of routes) {
        if (route.method !== method) continue;
        let match = null;
        if (route.isRegex) {
          match = pathname.match(route.path);
          if (!match) continue;
        } else if (route.path !== pathname) {
          continue;
        }

        if (route.auth) {
          const given = req.headers["x-gemini-watch-token"];
          if (!tokenMatches(given, getToken())) {
            sendJSON(res, 401, { ok: false, error: "unauthorized" });
            return;
          }
        }

        await route.handler(req, res, { url, match });
        return;
      }

      sendJSON(res, 404, { ok: false, error: "not_found" });
    } catch (err) {
      log("route_failed", { error: errorCode(err) });
      if (!res.headersSent) {
        sendJSON(res, 500, { ok: false, error: "internal_error" });
      } else {
        res.end();
      }
    } finally {
      inFlight -= 1;
      notifyIdle();
    }
  }

  return {
    addRoute,
    handleRequest,
    waitForIdle,
    getInFlightCount: () => inFlight,
    listRoutes: () =>
      routes.map((r) => ({
        method: r.method,
        path: r.isRegex ? String(r.path) : r.path,
        auth: r.auth,
      })),
  };
}
