import os from "node:os";
import { clampInt, isValidIdentifier } from "../../core/config.mjs";

const DEFAULT_TIMEOUT_MS = 90000;
const DEFAULT_MAX_TIMEOUT_MS = 120000;

export function compactText(text, maxLen) {
  const str = String(text ?? "").replace(/\n+$/, "");
  if (!str) return "";
  if (str.length <= maxLen) return str;
  if (maxLen < 60) return `${str.slice(0, Math.max(1, maxLen - 1))}…`;
  const markerReserve = 28;
  const keep = maxLen - markerReserve;
  const headLen = Math.floor(keep * 0.45);
  const tailLen = keep - headLen;
  const omitted = str.length - headLen - tailLen;
  return `${str.slice(0, headLen)}\n...(略 ${omitted} 字符)...\n${str.slice(-tailLen)}`;
}

export function compactReplyMarkdown(markdown, maxLen) {
  const cleaned = String(markdown ?? "")
    .replace(
      /(?:^|\n)(`{3,})[^\n]*\n[ \t]*#\s*run(?:[ \t]*:?(?:[ \t]+(?:cwd|timeout)=(?:"[^"]+"|'[^']+'|[^\s"']+))*[ \t]*)?\n[\s\S]*?\n\1(?=\n|$)/gi,
      "\n[执行 # run 命令]\n",
    )
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return compactText(cleaned, maxLen);
}

export function buildHandoffSummary({
  conversationId,
  execRecords = [],
  replyRecords = [],
  execTotal,
  replyTotal,
  execLimit = 8,
  replyLimit = 3,
  maxChars = 8000,
  defaultCwd = os.homedir(),
  allowedRoots = [os.homedir()],
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxTimeoutMs = DEFAULT_MAX_TIMEOUT_MS,
}) {
  const convExecs = execRecords.filter((r) => r && r.conversation_id === conversationId);
  const convReplies = replyRecords.filter((r) => r && r.conversation_id === conversationId);
  const totalExecCount = Number.isInteger(execTotal)
    ? Math.max(execTotal, convExecs.length)
    : convExecs.length;
  const totalReplyCount = Number.isInteger(replyTotal)
    ? Math.max(replyTotal, convReplies.length)
    : convReplies.length;

  const selectedExecs = convExecs.slice(-execLimit);
  const selectedReplies = replyLimit > 0 ? convReplies.slice(-replyLimit) : [];
  const latestReply = convReplies.at(-1) ?? null;
  const title = typeof latestReply?.title === "string" ? latestReply.title : "";
  const url = typeof latestReply?.url === "string" ? latestReply.url : "";

  const renderPrompt = (execExcerptLen, replyExcerptLen, execSlice, replySlice) => {
    const lines = [];
    lines.push("[会话交接摘要]");
    lines.push(`原会话 ID：${conversationId}${title ? ` | 标题：${title}` : ""}`);
    if (url) lines.push(`原会话链接：${url}`);
    lines.push(
      `统计：累计执行 # run ${totalExecCount} 次（附最近 ${execSlice.length} 次），累计助手回复 ${totalReplyCount} 轮（附最近 ${replySlice.length} 轮）`,
    );

    if (replySlice.length > 0) {
      lines.push("");
      lines.push("[最近回复要点]");
      replySlice.forEach((r, idx) => {
        const turnNo = totalReplyCount - replySlice.length + idx + 1;
        const snippet = compactReplyMarkdown(r.markdown ?? r.plain ?? "", replyExcerptLen);
        lines.push(`- 回复 #${turnNo}: ${snippet || "(空)"}`);
      });
    }

    if (execSlice.length > 0) {
      lines.push("");
      lines.push("[最近 # run 执行记录]");
      execSlice.forEach((r, idx) => {
        const execNo = totalExecCount - execSlice.length + idx + 1;
        let status;
        if (r.error) status = `error=${r.error}`;
        else if (r.timed_out) status = `timeout(${r.duration_ms}ms)`;
        else
          status = `exit=${r.exit_code}${r.signal ? ` signal=${r.signal}` : ""} · ${r.duration_ms}ms`;
        lines.push(`(${execNo}) ${status} · cwd=${r.cwd || defaultCwd}`);
        lines.push(
          `$ ${String(r.command ?? "")
            .split("\n")
            .join("\n  ")}`,
        );
        if (typeof r.stdout === "string" || typeof r.stderr === "string") {
          const out = compactText(r.stdout ?? "", execExcerptLen);
          const err = compactText(r.stderr ?? "", Math.min(200, execExcerptLen));
          if (out) lines.push(`stdout:\n${out}`);
          if (err) lines.push(`stderr:\n${err}`);
        } else {
          lines.push(
            `(旧记录未保存输出，stdout=${r.stdout_bytes ?? 0}B, stderr=${r.stderr_bytes ?? 0}B)`,
          );
        }
      });
    }

    const timeoutS = Math.max(1, Math.round(timeoutMs / 1000));
    const maxTimeoutS = Math.max(timeoutS, Math.round(maxTimeoutMs / 1000));
    const rootsText = allowedRoots.join(", ");
    lines.push("");
    lines.push("[继续执行约定]");
    lines.push(
      `- 需要执行命令时输出 fenced 代码块，首行为 \`# run\`（默认 cwd=${defaultCwd}）或 \`# run cwd=<路径>\`（允许根目录：${rootsText}），支持可选 \`timeout=<秒>\` 覆盖单块超时。`,
    );
    lines.push(
      `- 每次回复最多 3 块、单块独立子 shell、默认超时 ${timeoutS}s（最高 ${maxTimeoutS}s）。请基于以上上下文继续未完成的任务，先说明当前理解与下一步计划。`,
    );
    return lines.join("\n");
  };

  let usedExecs = selectedExecs;
  let usedReplies = selectedReplies;
  let truncated = false;
  let prompt = renderPrompt(420, 500, usedExecs, usedReplies);

  if (prompt.length > maxChars) {
    truncated = true;
    prompt = renderPrompt(180, 240, usedExecs, usedReplies);
  }
  if (prompt.length > maxChars && (usedExecs.length > 3 || usedReplies.length > 1)) {
    if (usedExecs.length > 3) usedExecs = usedExecs.slice(-Math.ceil(usedExecs.length / 2));
    if (usedReplies.length > 1) usedReplies = usedReplies.slice(-1);
    prompt = renderPrompt(140, 180, usedExecs, usedReplies);
  }
  if (prompt.length > maxChars && usedReplies.length > 0) {
    usedReplies = [];
    prompt = renderPrompt(140, 0, usedExecs, usedReplies);
  }
  if (prompt.length > maxChars) {
    const suffix = "\n...(交接摘要已按 max_chars 截断)";
    if (maxChars <= suffix.length) prompt = suffix.slice(0, maxChars);
    else prompt = `${prompt.slice(0, maxChars - suffix.length)}${suffix}`;
  }

  return {
    conversation_id: conversationId,
    title,
    url,
    exec_total: totalExecCount,
    exec_included: usedExecs.length,
    reply_total: totalReplyCount,
    reply_included: usedReplies.length,
    truncated,
    executions: usedExecs.map((r) => ({
      received_at: r.received_at ?? null,
      cwd: r.cwd ?? null,
      command: r.command ?? "",
      exit_code: r.exit_code ?? null,
      timed_out: r.timed_out === true,
      duration_ms: r.duration_ms ?? null,
      error: r.error ?? null,
    })),
    prompt,
  };
}

export default {
  name: "handoff",
  order: 20,
  register(ctx) {
    ctx.registerHealth("handoff", () => ({
      endpoint: "/api/handoff",
    }));

    ctx.addRoute(
      "GET",
      "/api/handoff",
      async (req, res, { url }) => {
        const conversationId = (url.searchParams.get("conversation_id") ?? "").trim();
        if (!isValidIdentifier(conversationId)) {
          ctx.http.sendJSON(res, 400, { ok: false, error: "invalid_conversation_id" });
          return;
        }
        const execLimit = clampInt(url.searchParams.get("limit"), 1, 20, 8);
        const replyLimit = clampInt(url.searchParams.get("replies"), 0, 10, 3);
        const maxChars = clampInt(url.searchParams.get("max_chars"), 1000, 20000, 8000);

        const execService = ctx.getService("exec");
        const execCfg = execService?.getConfig ? execService.getConfig() : null;

        const [execTail, replyTail] = await Promise.all([
          execService?.jsonlPath
            ? ctx.storage.readTailMatchingJsonl(execService.jsonlPath, {
                conversationId,
                limit: execLimit,
              })
            : Promise.resolve({ records: [], total: 0 }),
          ctx.storage.readTailMatchingJsonl(ctx.config.repliesJsonlPath, {
            conversationId,
            limit: replyLimit > 0 ? replyLimit : 1,
          }),
        ]);

        const summary = buildHandoffSummary({
          conversationId,
          execRecords: execTail.records,
          replyRecords: replyTail.records,
          execTotal: execTail.total,
          replyTotal: replyTail.total,
          execLimit,
          replyLimit,
          maxChars,
          defaultCwd: execCfg?.cwd ?? ctx.config.defaultCwd,
          allowedRoots: execCfg?.allowedRoots ?? [ctx.config.defaultCwd],
          timeoutMs: execCfg?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          maxTimeoutMs: execCfg?.maxTimeoutMs ?? DEFAULT_MAX_TIMEOUT_MS,
        });
        ctx.http.sendJSON(res, 200, { ok: true, ...summary });
      },
      { auth: true },
    );
  },
};
