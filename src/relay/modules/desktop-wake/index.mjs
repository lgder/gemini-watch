import net from "node:net";
import path from "node:path";

const DEFAULT_WAKE_SOCKET_NAME = "google-gemini-connector-wake.sock";
const SOCKET_TIMEOUT_MS = 3000;

export function resolveWakeSocketPath(env = process.env) {
  const explicit = String(env.GEMINI_CONNECTOR_WAKE_SOCKET ?? "").trim();
  if (explicit) return explicit;
  const runtimeDir = String(env.XDG_RUNTIME_DIR ?? "").trim();
  if (runtimeDir) return path.join(runtimeDir, DEFAULT_WAKE_SOCKET_NAME);
  if (typeof process.getuid === "function") {
    return path.join(`/run/user/${process.getuid()}`, DEFAULT_WAKE_SOCKET_NAME);
  }
  return "";
}

export function normalizeConversationKey(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  if (/^c_[a-zA-Z0-9_-]+$/.test(trimmed)) return trimmed;
  if (/^[a-zA-Z0-9_-]+$/.test(trimmed)) return `c_${trimmed}`;
  return "";
}

export function sendWakeCommand(socketPath, payload, timeoutMs = SOCKET_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    if (!socketPath) {
      reject(Object.assign(new Error("wake_socket_unsupported"), { code: "ENOTSUP" }));
      return;
    }
    const client = net.createConnection(socketPath);
    let settled = false;
    let buf = "";

    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.destroy();
      if (err) reject(err);
      else resolve(data);
    };

    const timer = setTimeout(() => {
      finish(Object.assign(new Error("wake_socket_timeout"), { code: "ETIMEDOUT" }));
    }, timeoutMs);

    client.once("error", (err) => finish(err));
    client.once("connect", () => {
      client.write(`${JSON.stringify(payload)}\n`);
    });
    client.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      const line = buf.slice(0, nl).trim();
      try {
        finish(null, JSON.parse(line));
      } catch (err) {
        finish(err);
      }
    });
    client.once("end", () => {
      if (settled) return;
      const line = buf.trim();
      if (!line) {
        finish(new Error("wake_socket_empty_reply"));
        return;
      }
      try {
        finish(null, JSON.parse(line));
      } catch (err) {
        finish(err);
      }
    });
  });
}

export default {
  name: "desktop-wake",
  order: 45,

  register(ctx) {
    const socketPath = resolveWakeSocketPath();

    ctx.registerHealth("desktop_wake", () => ({
      endpoint: "/api/desktop-wake",
      socket: socketPath || null,
    }));

    ctx.addRoute("GET", "/api/desktop-wake/status", async (_req, res) => {
      try {
        const reply = await sendWakeCommand(socketPath, { cmd: "STATUS" });
        ctx.http.sendJSON(res, 200, { ok: Boolean(reply?.ok), socket: socketPath, ...reply });
      } catch (err) {
        ctx.http.sendJSON(res, 503, {
          ok: false,
          error: "connector_wake_unavailable",
          detail: err?.code || err?.message || "unknown",
          socket: socketPath || null,
        });
      }
    });

    ctx.addRoute("POST", "/api/desktop-wake", async (req, res) => {
      const parsed = await ctx.http.readJsonBody(req, ctx.config.maxBodyBytes);
      if (!parsed.ok) {
        ctx.http.sendJSON(res, parsed.status ?? 400, {
          ok: false,
          error: parsed.error || "invalid_json",
        });
        return;
      }
      const body = parsed.body && typeof parsed.body === "object" ? parsed.body : {};

      const key = normalizeConversationKey(body.key ?? body.conversation_id ?? "");
      if (!key) {
        ctx.http.sendJSON(res, 400, { ok: false, error: "invalid_conversation_id" });
        return;
      }
      const ttlSec = Number.isFinite(Number(body.ttl_sec))
        ? Math.max(30, Math.min(1800, Math.floor(Number(body.ttl_sec))))
        : 300;

      try {
        const reply = await sendWakeCommand(socketPath, {
          cmd: "WAKE_SESSION",
          key,
          ttl_sec: ttlSec,
        });
        ctx.log("desktop_wake_sent", {
          key,
          ok: Boolean(reply?.ok),
          device_name: reply?.device_name || "",
        });
        ctx.http.sendJSON(res, reply?.ok ? 200 : 502, {
          ok: Boolean(reply?.ok),
          socket: socketPath,
          ...reply,
        });
      } catch (err) {
        ctx.log("desktop_wake_failed", {
          key,
          error: err?.code || err?.message || "unknown",
        });
        ctx.http.sendJSON(res, 503, {
          ok: false,
          error: "connector_wake_unavailable",
          detail: err?.code || err?.message || "unknown",
          socket: socketPath || null,
        });
      }
    });
  },
};
