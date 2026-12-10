import crypto from "node:crypto";
import { errorCode, isValidIdentifier, utf8Bytes } from "./config.mjs";
import { readJsonBody, sendJSON } from "./http.mjs";
import { appendJsonl } from "./storage.mjs";

function hashID(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex").slice(0, 16);
}

export function createRepliesCore({ config, addRoute, log }) {
  const subscribers = [];
  let receivedCount = 0;
  let lastReply = null;

  function onReplySaved(nameOrFn, maybeFn) {
    let name;
    let fn;
    if (typeof nameOrFn === "function") {
      fn = nameOrFn;
      name = fn.name || `hook_${subscribers.length + 1}`;
    } else if (typeof nameOrFn === "string" && typeof maybeFn === "function") {
      name = nameOrFn.trim() || `hook_${subscribers.length + 1}`;
      fn = maybeFn;
    } else {
      throw new TypeError("onReplySaved requires (fn) or (name, fn)");
    }
    subscribers.push({ name, fn });
    return () => {
      const idx = subscribers.findIndex((s) => s.fn === fn && s.name === name);
      if (idx >= 0) subscribers.splice(idx, 1);
    };
  }

  async function handlePostReply(req, res) {
    const parsed = await readJsonBody(req, config.maxBodyBytes);
    if (!parsed.ok) {
      sendJSON(res, parsed.status, { ok: false, error: parsed.error });
      return;
    }
    const payload = parsed.body;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      sendJSON(res, 400, { ok: false, error: "bad_payload" });
      return;
    }

    const conversationId =
      typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";
    const turnId = typeof payload.turnId === "string" ? payload.turnId.trim() : "";
    const markdown = typeof payload.markdown === "string" ? payload.markdown : "";
    const plain = typeof payload.plain === "string" ? payload.plain : "";

    if (!isValidIdentifier(conversationId)) {
      sendJSON(res, 400, { ok: false, error: "invalid_conversation_id" });
      return;
    }
    if (!isValidIdentifier(turnId)) {
      sendJSON(res, 400, { ok: false, error: "invalid_turn_id" });
      return;
    }
    if (markdown.trim() === "") {
      sendJSON(res, 400, { ok: false, error: "empty_text" });
      return;
    }

    const fullBytes = utf8Bytes(markdown);
    const silent = payload.silent === true;
    const hasFocus = payload.hasFocus === true;
    const pageVisible = payload.pageVisible !== false;
    const pageFocused = hasFocus && pageVisible;
    const meta =
      payload.meta && typeof payload.meta === "object" && !Array.isArray(payload.meta)
        ? payload.meta
        : {};

    const record = {
      received_at: new Date().toISOString(),
      title: typeof payload.title === "string" ? payload.title : "",
      conversation_id: conversationId,
      turn_id: turnId,
      url: typeof payload.url === "string" ? payload.url : "",
      model: typeof payload.model === "string" ? payload.model : null,
      chars: typeof payload.chars === "number" ? payload.chars : markdown.length,
      utf8_bytes: fullBytes,
      notified: payload.notified === true,
      notify_path: typeof payload.notifyPath === "string" ? payload.notifyPath.slice(0, 16) : null,
      silent,
      has_focus: hasFocus,
      page_visible: pageVisible,
      page_focused: pageFocused,
      client: typeof payload.client === "string" ? payload.client : null,
      meta,
      markdown,
      plain,
    };

    try {
      await appendJsonl(config.repliesJsonlPath, record);
    } catch (err) {
      log("jsonl_append_failed", { error: errorCode(err) });
      sendJSON(res, 500, { ok: false, error: "jsonl_append_failed" });
      return;
    }

    receivedCount += 1;
    lastReply = {
      at: record.received_at,
      conversation_id: conversationId,
      turn_id: turnId,
      chars: record.chars,
      silent,
      page_focused: pageFocused,
      notify_path: record.notify_path,
    };

    log(silent ? "reply_silent" : "reply_saved", {
      conversation_hash: hashID(conversationId),
      turn_hash: hashID(turnId),
      chars: markdown.length,
      utf8_bytes: fullBytes,
    });

    // 落盘后同步 await 所有 onReplySaved 订阅者，异常独立隔离，绝不破坏 200 响应
    const hooks = {};
    const event = { record, payload, meta };
    for (const sub of subscribers) {
      try {
        const hookResult = await sub.fn(event);
        hooks[sub.name] = hookResult === undefined ? { ok: true } : hookResult;
      } catch (err) {
        const errText = errorCode(err);
        log("reply_hook_failed", { module: sub.name, error: errText });
        hooks[sub.name] = { ok: false, error: errText };
      }
    }

    sendJSON(res, 200, {
      ok: true,
      silent,
      chars: record.chars,
      utf8_bytes: fullBytes,
      jsonl: config.repliesJsonlPath,
      hooks,
    });
  }

  addRoute("POST", "/api/replies", handlePostReply, { auth: true });

  return {
    onReplySaved,
    getStats: () => ({ received: receivedCount, lastReply }),
  };
}
