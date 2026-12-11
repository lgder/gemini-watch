const EXEC_LIMIT_PER_TURN = 3;
const EXEC_MESSAGE_MAX_CHARS = 10000;
const EXEC_TIMEOUT_MS = 90000;
const EXEC_MIN_TIMEOUT_MS = 1000;
const EXEC_MAX_TIMEOUT_MS = 120000;
const AUTO_SEND_DELAY_MIN_MS = 1500;
const AUTO_SEND_DELAY_MAX_MS = 4000;
const FALLBACK_STORAGE_KEY = "gemini_watch_pending_fallback";
const EXEC_HANDLED_STORAGE_KEY = "gemini_watch_exec_handled_v1";
const EXEC_HANDLED_MAX_ENTRIES = 500;
const CATCHUP_SETTLE_MS = 350;
const CATCHUP_TEST_SETTLE_MS = 10;
const CATCHUP_MAX_WAIT_MS = 8000;
const CATCHUP_DEBOUNCE_CAP_MS = 1000;

const DANGER_PATTERNS = [
  {
    name: "rm-root-or-home",
    re: /\brm\s+[^\n]*\s(?:"?\/[*"]?(?:\s|$)|"?~[\\/]?["']?(?:\s|$)|"?\$HOME[\\/]?["']?(?:\s|$))/i,
  },
  {
    name: "win-rm-root-or-home",
    re: /\b(?:remove-item|ri|rm|del|erase|rd|rmdir)\b[^\n]*?(?:(?:^|[\s"'=])[a-z]:[\\/](?:\*|"|'|$|\s)|(?:^|[\s"'=])~[\\/]?(?:["']|\s|$)|(?:^|[\s"'=])\$home[\\/]?(?:["']|\s|$)|\$env:(?:userprofile|systemroot|windir)\b|(?:^|[\s"'=])[a-z]:[\\/]windows(?:[\\/]|["']|\s|$))/i,
  },
  { name: "mkfs", re: /\bmkfs(?:\.\w+)?\b/ },
  {
    name: "win-disk-format",
    re: /(?:\b(?:format-volume|clear-disk|initialize-disk|remove-partition|diskpart|bcdedit)\b|(?:^|[\s;|&])format(?:\.com)?\s+[a-z]:|\bvssadmin\s+delete\s+shadows\b)/i,
  },
  { name: "dd-to-block-device", re: /\bdd\b[^\n]*\bof=\/dev\/(?!null\b|zero\b)/ },
  { name: "fork-bomb", re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/ },
  {
    name: "power-state",
    re: /\b(?:shutdown|reboot|poweroff|halt|stop-computer|restart-computer)\b/i,
  },
  { name: "write-block-device", re: />\s*\/dev\/(?:sd|nvme|vd|hd)/ },
  { name: "chmod-root", re: /\bchmod\s+-R\s+(?:777|a\+rwx)\s+\/(?:\s|$)/ },
  {
    name: "curl-pipe-shell",
    re: /\b(?:curl|wget|irm|iwr|invoke-restmethod|invoke-webrequest)\b[\s\S]*?\|\s*(?:sudo\s+)?(?:bash|sh|zsh|iex|invoke-expression)\b/i,
  },
  {
    name: "ps-download-exec",
    re: /(?:downloadstring\s*\(|\[scriptblock\]::create\s*\(|\b(?:powershell|pwsh)(?:\.exe)?\b[^\n]*\s-(?:ec|e|en|enc|encodedcommand)\b)/i,
  },
  { name: "win-uac-elevate", re: /\b(?:start-process|saps|start)\b[^\n]*\s-verb\s+runas\b/i },
  {
    name: "win-reg-hklm",
    re: /\b(?:reg\s+delete|remove-item)\b[^\n]*\b(?:hklm|hkey_local_machine)\b/i,
  },
  { name: "sudo", re: /(?:^|[\s;|&("'])sudo(?:\s|$)/ },
];

export default {
  name: "exec",
  order: 20,
  descriptionFragment: "# run（含 cwd）本机命令执行、失败兜底与协议注入",

  register(ctx) {
    const { dom, composer, relay, showToast, renderHud, reportDiag, setRunningStatus, withBusy } =
      ctx;
    const {
      BODY,
      COPY,
      RESPONSE,
      RESPONSE_ERROR,
      STOP,
      USER_QUERY,
      copyText,
      currentRouteInfo,
      domEl,
      hashText,
      normalizeWs,
    } = dom;
    const { markdownOf } = ctx.markdown;
    const {
      attachTextAsFileToComposer,
      captureComposerCaret,
      fillComposerAndSend,
      insertIntoComposer,
      visibleComposer,
    } = composer;

    const execHandled = new Set();
    let execConversationId = null;
    let execCountInConversation = 0;
    const fallbackCards = [];
    let lastRouteConvId = currentRouteInfo().conversationId;
    let lastObservedTurnId = "";
    let pendingCatchup = null;

    function readPersistedHandled() {
      try {
        if (typeof localStorage === "undefined") return [];
        const raw = localStorage.getItem(EXEC_HANDLED_STORAGE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string" && x) : [];
      } catch {
        return [];
      }
    }

    function syncHandledFromStorage() {
      for (const key of readPersistedHandled()) {
        execHandled.add(key);
      }
    }

    function hasExecHandled(key) {
      if (execHandled.has(key)) return true;
      syncHandledFromStorage();
      return execHandled.has(key);
    }

    function markExecHandled(key) {
      const merged = new Set(readPersistedHandled());
      for (const existing of execHandled) merged.add(existing);
      merged.delete(key);
      merged.add(key);
      const trimmed = [...merged].slice(-EXEC_HANDLED_MAX_ENTRIES);
      execHandled.clear();
      for (const item of trimmed) execHandled.add(item);
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem(EXEC_HANDLED_STORAGE_KEY, JSON.stringify(trimmed));
        }
      } catch {
        /* 忽略 localStorage 写入失败 */
      }
    }

    function makeBlockKey(turnId, index, block) {
      const blockTimeoutMs = block.timeoutMs ?? EXEC_TIMEOUT_MS;
      return `${turnId}:${index}:${hashText(`${block.cwd ?? ""}\n${blockTimeoutMs}\n${block.command}`)}`;
    }

    function firstDangerPattern(command) {
      const raw = String(command ?? "");
      const normalized = raw.replace(/`(?=[a-zA-Z0-9_-])/g, "");
      for (const item of DANGER_PATTERNS) {
        if (item.re.test(raw) || (normalized !== raw && item.re.test(normalized))) {
          return item.name;
        }
      }
      return null;
    }

    function parseRunHeader(line) {
      const match = /^\s*#\s*run\b\s*:?(?:\s+(.*))?$/i.exec(line || "");
      if (!match) return null;
      const rawArgs = (match[1] ?? "").trim();
      if (!rawArgs) return { cwd: null, timeoutMs: null };
      let cwd = null;
      let timeoutMs = null;
      let rest = rawArgs;
      while (rest.length > 0) {
        const opt = /^([a-z_]+)=(?:"([^"]*)"|'([^']*)'|([^\s"']+))(?:\s+(.*))?$/i.exec(rest);
        if (!opt) return null;
        const key = opt[1].toLowerCase();
        const val = (opt[2] ?? opt[3] ?? opt[4] ?? "").trim();
        if (!val) return null;
        if (key === "cwd") {
          if (cwd !== null) return null;
          cwd = val;
        } else if (key === "timeout") {
          if (timeoutMs !== null) return null;
          if (!/^\d+(?:\.\d+)?$/.test(val)) return null;
          const seconds = Number(val);
          if (!Number.isFinite(seconds) || seconds <= 0) return null;
          timeoutMs = Math.min(
            EXEC_MAX_TIMEOUT_MS,
            Math.max(EXEC_MIN_TIMEOUT_MS, Math.round(seconds * 1000)),
          );
        } else {
          return null;
        }
        rest = (opt[5] ?? "").trim();
      }
      return { cwd, timeoutMs };
    }

    function findRunBlocks(markdown) {
      const normalized = String(markdown ?? "").replace(/\r\n/g, "\n");
      const blocks = [];
      const fence = /(?:^|\n)(`{3,})[^\n]*\n([\s\S]*?)\n\1(?=\n|$)/g;
      let match;
      while ((match = fence.exec(normalized)) !== null) {
        const lines = match[2].split("\n");
        const header = parseRunHeader(lines[0] || "");
        if (!header) continue;
        const command = lines.slice(1).join("\n").trim();
        if (command) blocks.push({ command, cwd: header.cwd, timeoutMs: header.timeoutMs });
      }
      return blocks;
    }

    function truncateForChat(text) {
      if (text.length <= EXEC_MESSAGE_MAX_CHARS) return text;
      return `${text.slice(0, EXEC_MESSAGE_MAX_CHARS - 160)}\n\n（结果过长已截断，完整输出见本机 relay 状态目录下的 exec.jsonl）`;
    }

    function formatExecResult(index, total, block, result) {
      let status;
      if (result.ok === false) {
        if (result.error === "cwd_not_allowed") {
          const roots = Array.isArray(result.allowed_roots) ? result.allowed_roots.join(", ") : "";
          status = `执行失败（cwd_not_allowed: ${result.cwd ?? block.cwd ?? ""}，允许根目录: ${roots || "默认"}）`;
        } else if (result.error === "bad_cwd") {
          status = `执行失败（bad_cwd: ${result.cwd ?? block.cwd ?? ""} 不存在或非目录）`;
        } else {
          status = `执行失败（${result.error ?? "unknown"}）`;
        }
      } else if (result.timed_out) {
        status = `超时，已终止（${result.duration_ms}ms）`;
      } else {
        status = `exit=${result.exit_code}${result.signal ? ` signal=${result.signal}` : ""} · ${result.duration_ms}ms`;
      }
      const effectiveCwd = result.cwd ?? block.cwd;
      const lines = [];
      lines.push(`[${index}/${total}] ${status}${effectiveCwd ? ` · cwd=${effectiveCwd}` : ""}`);
      lines.push(`$ ${block.command.split("\n").join("\n  ")}`);
      lines.push("stdout:");
      lines.push((result.stdout ?? "").replace(/\n+$/, "") || "(空)");
      const stderr = (result.stderr ?? "").replace(/\n+$/, "");
      if (stderr) {
        lines.push("stderr:");
        lines.push(stderr);
      }
      if (result.truncated) {
        const limitKiB = result.max_output_bytes
          ? `${Math.round(result.max_output_bytes / 1024)} KiB`
          : "上限";
        lines.push(`（输出超过 ${limitKiB}，已截断）`);
      }
      return lines.join("\n");
    }

    function buildAttachmentSummary(blocks, blockResults, filename, fullChars) {
      const lines = [
        `本机执行结果超过 ${EXEC_MESSAGE_MAX_CHARS} 字符（共 ${fullChars} 字符），完整输出已作为附件 \`${filename}\` 上传，请结合附件内容继续处理：`,
      ];
      blocks.forEach((block, idx) => {
        const info = blockResults[idx];
        if (!info) return;
        const cmdOneLine = String(block.command ?? "")
          .replace(/\s+/g, " ")
          .trim();
        const cmdPreview = cmdOneLine.length > 100 ? `${cmdOneLine.slice(0, 99)}…` : cmdOneLine;
        const cwdPart = info.cwd ? ` · cwd=${info.cwd}` : "";
        lines.push(
          `- [${idx + 1}/${blocks.length}] ${info.status}${cwdPart} · \`$ ${cmdPreview}\``,
        );
      });
      return lines.join("\n");
    }

    function errorLabel(card) {
      switch (card.error) {
        case "composer_not_empty":
          return "原因：输入框内有未发送草稿（已保留草稿）";
        case "wrong_conversation": {
          const shortId = card.conversationId ? card.conversationId.slice(0, 12) : "原会话";
          return `原因：已切离目标会话（${shortId}）`;
        }
        case "send_button_not_ready":
          return "原因：发送按钮未在 3 秒内就绪";
        case "no_composer":
          return "原因：当前页面未找到输入框";
        case "paste_failed":
          return "原因：输入框未能接收粘贴内容，请点「复制结果」后手动粘贴";
        case "restored_from_navigation":
          return "已切回原会话，可继续发送或追加执行结果";
        default:
          return `原因：${card.error || "发送失败"}`;
      }
    }

    function savePendingFallback(card) {
      try {
        sessionStorage.setItem(
          FALLBACK_STORAGE_KEY,
          JSON.stringify({
            turnId: card.turnId,
            conversationId: card.conversationId,
            targetUrl: card.targetUrl,
            error: "restored_from_navigation",
            message: card.message,
            summary: card.summary,
            blocksCount: card.blocksCount,
            backendLabel: card.backendLabel || "",
            createdAt: Date.now(),
          }),
        );
      } catch {
        /* 忽略 storage 限制 */
      }
    }

    function dismissFallbackCard(turnId) {
      const idx = fallbackCards.findIndex((c) => c.turnId === turnId);
      if (idx >= 0) {
        fallbackCards.splice(idx, 1);
        renderHud();
      }
    }

    function pushFallbackCard(card) {
      const idx = fallbackCards.findIndex((c) => c.turnId === card.turnId);
      if (idx >= 0) fallbackCards.splice(idx, 1);
      fallbackCards.unshift({ expanded: false, copied: false, ...card });
      if (fallbackCards.length > 5) fallbackCards.length = 5;
      renderHud();
    }

    function restorePendingFallback() {
      try {
        const raw = sessionStorage.getItem(FALLBACK_STORAGE_KEY);
        if (!raw) return;
        const item = JSON.parse(raw);
        if (!item || Date.now() - Number(item.createdAt || 0) > 10 * 60 * 1000) {
          sessionStorage.removeItem(FALLBACK_STORAGE_KEY);
          return;
        }
        const { conversationId } = currentRouteInfo();
        if (item.conversationId && conversationId === item.conversationId) {
          sessionStorage.removeItem(FALLBACK_STORAGE_KEY);
          pushFallbackCard(item);
        }
      } catch {
        /* 忽略损坏数据 */
      }
    }

    function navigateToConversation(conversationId, targetUrl) {
      if (conversationId && !conversationId.startsWith("local:")) {
        const link = [...document.querySelectorAll("conversations-list a[href]")].find((a) =>
          a.href.includes(conversationId),
        );
        if (link) {
          link.click();
          return;
        }
      }
      if (targetUrl) location.assign(targetUrl);
    }

    function renderFallbackCard(card) {
      const { conversationId: currentConvId } = currentRouteInfo();
      const isRemoteConv = Boolean(
        card.conversationId && !card.conversationId.startsWith("local:"),
      );
      const isDifferentConv = isRemoteConv && currentConvId !== card.conversationId;
      const editor = visibleComposer();
      const existingText = editor ? (editor.innerText || "").trim() : "";
      const hasDraft = Boolean(existingText);
      const matchesExisting = hasDraft && normalizeWs(existingText) === normalizeWs(card.message);

      const buttons = [];
      if (isDifferentConv) {
        buttons.push(
          domEl(
            "button",
            {
              type: "button",
              className: "gw-btn gw-btn-primary",
              onClick: () => {
                savePendingFallback(card);
                dismissFallbackCard(card.turnId);
                navigateToConversation(card.conversationId, card.targetUrl);
              },
            },
            "切回原会话",
          ),
        );
      } else if (hasDraft && !matchesExisting) {
        buttons.push(
          domEl(
            "button",
            {
              type: "button",
              className: "gw-btn gw-btn-primary",
              onClick: async () => {
                const res = await insertIntoComposer(card.message, {
                  append: true,
                  autoSend: false,
                });
                if (res.ok) {
                  dismissFallbackCard(card.turnId);
                  showToast("已追加到输入框（未自动发送）");
                } else {
                  card.error = res.error;
                  renderHud();
                }
              },
            },
            "追加到输入框",
          ),
        );
      } else {
        buttons.push(
          domEl(
            "button",
            {
              type: "button",
              className: "gw-btn gw-btn-primary",
              onClick: async () => {
                const res = await fillComposerAndSend(card.message, { matchExisting: true });
                if (res.ok) {
                  dismissFallbackCard(card.turnId);
                  reportDiag("result_sent", {
                    blocks: card.blocksCount ?? 1,
                    chars: card.message.length,
                    conversation_id: card.conversationId,
                    via: "fallback_retry",
                  });
                  showToast("结果已发回会话");
                } else {
                  card.error = res.error;
                  renderHud();
                }
              },
            },
            "填入并发送",
          ),
        );
        buttons.push(
          domEl(
            "button",
            {
              type: "button",
              className: "gw-btn",
              onClick: async () => {
                const res = await insertIntoComposer(card.message, {
                  append: true,
                  autoSend: false,
                  matchExisting: true,
                });
                if (res.ok) {
                  dismissFallbackCard(card.turnId);
                  showToast("已填入输入框");
                } else {
                  card.error = res.error;
                  renderHud();
                }
              },
            },
            "仅填入",
          ),
        );
      }

      buttons.push(
        domEl(
          "button",
          {
            type: "button",
            className: "gw-btn",
            onClick: async () => {
              const ok = await copyText(card.message);
              if (ok) {
                card.copied = true;
                renderHud();
                setTimeout(() => {
                  card.copied = false;
                  renderHud();
                }, 1800);
              } else {
                showToast("剪贴板复制失败，请点「预览」手动复制");
              }
            },
          },
          card.copied ? "已复制 ✓" : "复制结果",
        ),
      );

      buttons.push(
        domEl(
          "button",
          {
            type: "button",
            className: "gw-btn",
            onClick: () => {
              card.expanded = !card.expanded;
              renderHud();
            },
          },
          card.expanded ? "收起" : "预览",
        ),
      );

      const children = [
        domEl(
          "div",
          { className: "gw-head" },
          domEl(
            "span",
            {},
            card.backendLabel
              ? `# run 执行完毕 · 未自动发送 [${card.backendLabel}]`
              : "# run 执行完毕 · 未自动发送",
          ),
          domEl(
            "button",
            {
              type: "button",
              className: "gw-close",
              "aria-label": "关闭",
              onClick: () => dismissFallbackCard(card.turnId),
            },
            "×",
          ),
        ),
        domEl("div", { className: "gw-meta" }, errorLabel(card)),
      ];
      if (card.summary) {
        children.push(domEl("div", { className: "gw-summary", title: card.summary }, card.summary));
      }
      if (card.expanded) {
        children.push(domEl("pre", { className: "gw-pre" }, card.message));
      }
      children.push(domEl("div", { className: "gw-actions" }, buttons));
      return domEl("div", { className: "gw-card", "data-turn-id": card.turnId }, children);
    }

    async function fetchExecMeta() {
      const fallback = {
        enabled: true,
        cwd: "~",
        allowed_roots: ["~"],
        timeout_ms: EXEC_TIMEOUT_MS,
        max_timeout_ms: EXEC_MAX_TIMEOUT_MS,
        max_output_bytes: 128 * 1024,
        max_command_bytes: 8 * 1024,
        os: "Linux",
        shell: "bash -lc",
        offline: true,
      };
      try {
        const { status, result } = await relay.request("GET", "/health", null, null, 2500);
        if (status !== 200 || !result?.ok || !result.exec) return fallback;
        return { ...fallback, ...result.exec, offline: false };
      } catch {
        return fallback;
      }
    }

    function buildProtocolSnippet(meta = {}) {
      const cwd = meta.cwd || "~";
      const roots =
        Array.isArray(meta.allowed_roots) && meta.allowed_roots.length > 0
          ? meta.allowed_roots
          : [cwd];
      const osLabel = meta.os || "Linux";
      const shellLabel = meta.shell || "bash -lc";
      const timeoutS = Math.max(1, Math.round((meta.timeout_ms || EXEC_TIMEOUT_MS) / 1000));
      const maxTimeoutS = Math.max(
        timeoutS,
        Math.round((meta.max_timeout_ms || EXEC_MAX_TIMEOUT_MS) / 1000),
      );
      const cmdKiB = Math.max(1, Math.round((meta.max_command_bytes || 8192) / 1024));
      const outKiB = Math.max(1, Math.round((meta.max_output_bytes || 128 * 1024) / 1024));
      const sameRoot = roots.length === 1 && roots[0] === cwd;
      const cwdRule = sameRoot
        ? `允许根目录与默认 cwd：\`${cwd}\``
        : `默认 cwd：\`${cwd}\`，允许根目录：${roots.map((r) => `\`${r}\``).join("、")}`;

      return [
        "[本机命令执行协议]",
        "需要在本机执行命令时，请输出 fenced 代码块，且代码块第一行必须是：",
        "- `# run`（在默认工作目录执行）",
        "- 或 `# run cwd=<路径>`（切换本次工作目录，支持 `~`）",
        `- 可选 \`timeout=<秒>\` 覆盖单块超时（可与 \`cwd=<路径>\` 混用，如 \`# run cwd=~/repo timeout=${maxTimeoutS}\`，上限 ${maxTimeoutS}s）`,
        "运行环境与限制：",
        `- ${osLabel}，\`${shellLabel}\`；${cwdRule}`,
        `- 单条回复最多 ${EXEC_LIMIT_PER_TURN} 块，不限会话总次数；各 \`# run\` 块在独立子 shell 中执行（前一块 \`cd\` 不影响下一块）`,
        `- 默认超时 ${timeoutS}s（单块最高 ${maxTimeoutS}s），单命令上限 ${cmdKiB} KiB，stdout/stderr 各上限 ${outKiB} KiB`,
        `- 回传消息超过 ${EXEC_MESSAGE_MAX_CHARS} 字符时优先自动打包为 Markdown 附件上传，失败则降级截断为纯文本回传`,
        "- 本机检索约定：若本机已安装 `omni`，优先用 `uv run omni search -s x,xhs,... --format md` 召回，再用 `uv run omni detail <source> <url> --format md` 深读",
        "- 执行后我会自动把退出码与输出作为用户消息发回；禁止执行破坏性或提权命令（如 rm 根/家目录、sudo、curl|sh 等）。",
      ].join("\n");
    }

    async function injectProtocolSnippet() {
      const editorBefore = visibleComposer();
      const savedCaret = editorBefore ? captureComposerCaret(editorBefore) : null;
      return withBusy(async () => {
        const meta = await fetchExecMeta();
        if (meta.enabled === false) {
          showToast("relay 已关闭命令执行（EXEC_ENABLED=0）", 3200);
          return;
        }
        const snippet = buildProtocolSnippet(meta);
        const res = await insertIntoComposer(`\n\n${snippet}`, {
          append: true,
          autoSend: false,
          insertAtCursor: true,
          caretPosition: "restore-cursor",
          savedCaret,
        });
        if (res.ok) {
          showToast(
            meta.offline
              ? "已注入 #run 协议（relay 离线，用默认参数）"
              : "已注入 #run 协议到输入框",
          );
        } else {
          const copied = await copyText(snippet);
          showToast(copied ? "未找到输入框，已将 #run 协议复制到剪贴板" : `注入失败：${res.error}`);
        }
      });
    }

    function currentExecCount(conversationId) {
      if (!execConversationId) return 0;
      if (conversationId)
        return conversationId === execConversationId ? execCountInConversation : 0;
      return execConversationId.startsWith("local:") ? execCountInConversation : 0;
    }

    function summarizeBlocks(blocks, statuses) {
      const firstCmd = blocks[0]?.command?.split("\n")[0]?.trim() ?? "";
      const preview = firstCmd.length > 36 ? `${firstCmd.slice(0, 35)}…` : firstCmd;
      return `${blocks.length} 块（${statuses.join(", ")}）· $ ${preview}`;
    }

    async function executeRunBlocks(markdown, conversationId, turnId, targetUrl = location.href) {
      const blocks = findRunBlocks(markdown).slice(0, EXEC_LIMIT_PER_TURN);
      if (blocks.length === 0) return;
      if (conversationId !== execConversationId) {
        execConversationId = conversationId;
        execCountInConversation = 0;
      }
      const targetPort = relay.getActivePort();
      const backendLabel = relay.isMultiBackendActive() ? relay.getActiveBackend().shortLabel : "";
      const sections = [];
      const statuses = [];
      const blockResults = [];
      try {
        for (let index = 0; index < blocks.length; index += 1) {
          const block = blocks[index];
          const { command, cwd, timeoutMs } = block;
          const blockTimeoutMs = timeoutMs ?? EXEC_TIMEOUT_MS;
          const key = makeBlockKey(turnId, index, block);
          if (hasExecHandled(key)) continue;
          markExecHandled(key);
          const danger = firstDangerPattern(command);
          if (danger) {
            const st = `拦截:${danger}`;
            statuses.push(st);
            blockResults[index] = { status: st, cwd: cwd ?? null };
            sections.push(
              `[${index + 1}/${blocks.length}] 已拒绝执行：命中危险模式 ${danger}（命令未在本机运行）${cwd ? ` · cwd=${cwd}` : ""}\n$ ${command}`,
            );
            continue;
          }
          execCountInConversation += 1;
          const backendPrefix = backendLabel ? `[${backendLabel}] ` : "";
          setRunningStatus(`⏳ ${backendPrefix}正在执行 # run (${index + 1}/${blocks.length})…`);
          let result;
          try {
            const execPayload = {
              command,
              conversation_id: conversationId,
              turn_id: turnId,
              block_index: index,
              timeout_ms: blockTimeoutMs,
            };
            if (cwd) execPayload.cwd = cwd;
            result = await relay.relayPost(
              "/api/exec",
              execPayload,
              blockTimeoutMs + 15000,
              targetPort,
            );
          } catch (error) {
            result = { ok: false, error: error?.message ?? "request_failed" };
          }
          let st;
          if (result.ok === false) st = `失败:${result.error ?? "error"}`;
          else if (result.timed_out) st = "超时";
          else st = `exit=${result.exit_code}`;
          statuses.push(st);
          blockResults[index] = { status: st, cwd: result.cwd ?? cwd ?? null };
          sections.push(formatExecResult(index + 1, blocks.length, block, result));
        }
      } finally {
        setRunningStatus(null);
      }
      if (sections.length === 0) return;
      const headerLine =
        sections.length > 1
          ? `本机执行结果（共 ${sections.length} 个独立块，各块在独立 subshell 中运行）：`
          : "本机执行结果：";
      const separator = sections.length > 1 ? "\n\n---\n\n" : "\n\n";
      const fullMessage = `${headerLine}\n\n${sections.join(separator)}`;
      const fallbackMessage = truncateForChat(fullMessage);
      const summary = summarizeBlocks(blocks, statuses);

      const { inApp, conversationId: currentConvId } = currentRouteInfo();
      const wrongConv =
        !inApp || (!conversationId.startsWith("local:") && currentConvId !== conversationId);
      if (wrongConv) {
        reportDiag(
          "result_send_failed",
          {
            error: "wrong_conversation",
            expected_conversation_id: conversationId,
            current_conversation_id: currentConvId,
          },
          targetPort,
        );
        pushFallbackCard({
          turnId,
          conversationId,
          targetUrl,
          error: "wrong_conversation",
          message: fallbackMessage,
          summary,
          blocksCount: sections.length,
          backendLabel,
        });
        return;
      }

      let message = fallbackMessage;
      let attachmentInfo = null;
      if (fullMessage.length > EXEC_MESSAGE_MAX_CHARS) {
        const editor = visibleComposer();
        const composerEmpty = Boolean(editor && !(editor.innerText || "").trim());
        if (composerEmpty) {
          const filename = `omni-exec-result-${Date.now()}.md`;
          const attached = await attachTextAsFileToComposer(editor, filename, fullMessage);
          if (attached.ok) {
            attachmentInfo = { filename, method: attached.method, fullChars: fullMessage.length };
            message = buildAttachmentSummary(blocks, blockResults, filename, fullMessage.length);
          }
        }
      }

      const sendDelayMs =
        typeof globalThis.__GEMINI_WATCH_TEST__ === "function"
          ? 0
          : Math.round(
              AUTO_SEND_DELAY_MIN_MS +
                Math.random() * (AUTO_SEND_DELAY_MAX_MS - AUTO_SEND_DELAY_MIN_MS),
            );
      const filled = await fillComposerAndSend(message, { sendDelayMs });
      if (!filled.ok) {
        console.warn(
          "[gemini-watch] 命令已处理，但结果无法回传聊天窗口:",
          filled.error,
          filled.detail ?? "",
        );
        reportDiag(
          "result_send_failed",
          {
            error: filled.error,
            chars: message.length,
            conversation_id: conversationId,
            ...(attachmentInfo
              ? { attached: true, attachment_filename: attachmentInfo.filename }
              : {}),
            ...filled.detail,
          },
          targetPort,
        );
        pushFallbackCard({
          turnId,
          conversationId,
          targetUrl,
          error: filled.error,
          message,
          summary,
          blocksCount: sections.length,
          backendLabel,
        });
        return;
      }
      const diagPayload = {
        blocks: sections.length,
        chars: message.length,
        conversation_id: conversationId,
        ...(attachmentInfo
          ? {
              attached: true,
              attachment_filename: attachmentInfo.filename,
              attachment_method: attachmentInfo.method,
              full_chars: attachmentInfo.fullChars,
            }
          : {}),
      };
      console.info("[gemini-watch] exec_result_sent", {
        blocks: sections.length,
        chars: message.length,
        ...(attachmentInfo ? { attached: true } : {}),
      });
      reportDiag("result_sent", diagPayload, targetPort);
    }

    function currentLatestVisibleResponseTurnId() {
      const resp = [...document.querySelectorAll(RESPONSE)].findLast(
        (node) => node.getClientRects().length,
      );
      const body = resp?.querySelector(BODY);
      return body?.id ? body.id.replace(/^model-response-message-content/, "") : "";
    }

    function clearPendingCatchup() {
      if (!pendingCatchup) return;
      if (pendingCatchup.timerId !== null) {
        clearTimeout(pendingCatchup.timerId);
      }
      pendingCatchup = null;
    }

    function inspectLatestResponseForRun({ staleTurnId = "" } = {}) {
      const { inApp, conversationId } = currentRouteInfo();
      if (!inApp || !conversationId) return { status: "no_conversation" };
      if (document.hidden || document.visibilityState === "hidden") {
        return { status: "hidden" };
      }
      const generating = [...document.querySelectorAll(STOP)].some(
        (btn) => btn.getClientRects().length,
      );
      if (generating) return { status: "busy" };

      const turns = [...document.querySelectorAll(`${RESPONSE}, ${USER_QUERY}`)].filter(
        (node) => node.getClientRects().length,
      );
      if (turns.length === 0) return { status: "empty" };
      const latestTurn = turns[turns.length - 1];
      if (!latestTurn.matches(RESPONSE)) return { status: "not_model_turn" };

      const body = latestTurn.querySelector(BODY);
      if (!body) return { status: "not_ready" };
      const turnId = body.id.replace(/^model-response-message-content/, "");
      if (!turnId) return { status: "not_ready" };
      if (staleTurnId && turnId === staleTurnId) return { status: "stale_dom" };
      lastObservedTurnId = turnId;

      if (ctx.observer?.isTurnCancelled?.(turnId)) return { status: "cancelled" };
      const busy = body.getAttribute("aria-busy");
      if (busy !== "false" || !latestTurn.querySelector(COPY)) return { status: "not_ready" };
      if (latestTurn.querySelector(RESPONSE_ERROR)) return { status: "error_response" };

      const markdown = markdownOf(body);
      if (!markdown) return { status: "no_run" };
      const blocks = findRunBlocks(markdown).slice(0, EXEC_LIMIT_PER_TURN);
      if (blocks.length === 0) return { status: "no_run" };

      const hasUnhandled = blocks.some(
        (block, index) => !hasExecHandled(makeBlockKey(turnId, index, block)),
      );
      if (!hasUnhandled) return { status: "already_handled" };

      return {
        status: "ready",
        conversationId,
        turnId,
        markdown,
        url: location.href,
      };
    }

    function catchupSettleMs() {
      return typeof globalThis.__GEMINI_WATCH_TEST__ === "function"
        ? CATCHUP_TEST_SETTLE_MS
        : CATCHUP_SETTLE_MS;
    }

    function runPendingCatchup() {
      const state = pendingCatchup;
      if (!state) return;
      state.timerId = null;
      const { conversationId } = currentRouteInfo();
      if (!conversationId || conversationId !== state.conversationId) {
        clearPendingCatchup();
        return;
      }
      const check = inspectLatestResponseForRun({ staleTurnId: state.staleTurnId });
      if (check.status === "ready") {
        clearPendingCatchup();
        executeRunBlocks(check.markdown, check.conversationId, check.turnId, check.url).catch(
          (error) =>
            console.warn("[gemini-watch] executeRunBlocks(catchup)", error?.message ?? error),
        );
        return;
      }
      const retryable =
        check.status === "empty" ||
        check.status === "not_ready" ||
        check.status === "stale_dom" ||
        check.status === "busy";
      if (!retryable || Date.now() - state.startedAt >= CATCHUP_MAX_WAIT_MS) {
        clearPendingCatchup();
      }
    }

    function armCatchupTimer({ fromMutation = false } = {}) {
      if (!pendingCatchup) return;
      const now = Date.now();
      if (now - pendingCatchup.startedAt >= CATCHUP_MAX_WAIT_MS) {
        if (pendingCatchup.timerId !== null) {
          clearTimeout(pendingCatchup.timerId);
          pendingCatchup.timerId = null;
        }
        runPendingCatchup();
        return;
      }
      if (
        fromMutation &&
        pendingCatchup.timerId !== null &&
        now - pendingCatchup.timerScheduledAt >= CATCHUP_DEBOUNCE_CAP_MS
      ) {
        return;
      }
      if (pendingCatchup.timerId !== null) {
        clearTimeout(pendingCatchup.timerId);
      } else {
        pendingCatchup.timerScheduledAt = now;
      }
      pendingCatchup.timerId = setTimeout(runPendingCatchup, catchupSettleMs());
    }

    function scheduleLatestRunCheck({ staleTurnId = "" } = {}) {
      const { inApp, conversationId } = currentRouteInfo();
      if (!inApp || !conversationId) {
        clearPendingCatchup();
        return;
      }
      if (document.hidden || document.visibilityState === "hidden") return;
      const preservedStale =
        !staleTurnId &&
        pendingCatchup &&
        pendingCatchup.conversationId === conversationId &&
        pendingCatchup.staleTurnId
          ? pendingCatchup.staleTurnId
          : staleTurnId;
      clearPendingCatchup();
      const now = Date.now();
      pendingCatchup = {
        conversationId,
        staleTurnId: preservedStale,
        startedAt: now,
        timerScheduledAt: now,
        timerId: null,
      };
      armCatchupTimer();
    }

    ctx.onReplyComplete((payload) => {
      if (payload.turnId) lastObservedTurnId = payload.turnId;
      executeRunBlocks(payload.markdown, payload.conversationId, payload.turnId, payload.url).catch(
        (error) => console.warn("[gemini-watch] executeRunBlocks", error?.message ?? error),
      );
    });

    ctx.onRouteChange(() => {
      const { conversationId } = currentRouteInfo();
      const prevConvId = lastRouteConvId;
      const staleTurnId =
        prevConvId && conversationId && prevConvId !== conversationId ? lastObservedTurnId : "";
      lastRouteConvId = conversationId;
      if (!conversationId) {
        clearPendingCatchup();
      } else {
        scheduleLatestRunCheck({ staleTurnId });
      }
      restorePendingFallback();
    });

    ctx.onDomMutation(() => {
      const { conversationId } = currentRouteInfo();
      if (conversationId && conversationId === lastRouteConvId) {
        const tid = currentLatestVisibleResponseTurnId();
        if (tid) lastObservedTurnId = tid;
      }
      if (pendingCatchup && conversationId === pendingCatchup.conversationId) {
        armCatchupTimer({ fromMutation: true });
      }
    });

    ctx.onStorage(EXEC_HANDLED_STORAGE_KEY, () => {
      syncHandledFromStorage();
    });

    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden && document.visibilityState !== "hidden") {
          scheduleLatestRunCheck();
        }
      });
    }

    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("focus", () => {
        scheduleLatestRunCheck();
      });
    }

    ctx.registerCardSlot(
      "exec-fallback",
      () => fallbackCards.map((card) => renderFallbackCard(card)),
      { order: 10 },
    );

    ctx.registerDockItem({
      id: "exec-protocol",
      order: 20,
      type: "button",
      render: ({ busy }) =>
        domEl(
          "button",
          {
            type: "button",
            className: "gw-dock-btn",
            disabled: busy,
            title: "在输入框当前光标后换行插入 #run 本机命令执行协议与环境信息",
            onMouseDown: (ev) => ev.preventDefault?.(),
            onClick: injectProtocolSnippet,
          },
          "+ #run 协议",
        ),
    });

    ctx.registerDockItem({
      id: "exec-counter",
      order: 90,
      type: "badge",
      when: (route) => Boolean(route.conversationId || currentExecCount(route.conversationId) > 0),
      render: ({ route }) => {
        const shownExecCount = currentExecCount(route.conversationId);
        return domEl(
          "span",
          {
            className: "gw-counter",
            title: "当前页面会话内已执行 # run 次数",
          },
          `${shownExecCount} 次`,
        );
      },
    });

    return {
      init() {
        syncHandledFromStorage();
        restorePendingFallback();
        scheduleLatestRunCheck();
      },
      testHooks: {
        parseRunHeader,
        findRunBlocks,
        formatExecResult,
        executeRunBlocks,
        buildAttachmentSummary,
        truncateForChat,
        EXEC_TIMEOUT_MS,
        EXEC_MESSAGE_MAX_CHARS,
        EXEC_HANDLED_STORAGE_KEY,
        buildProtocolSnippet,
        injectProtocolSnippet,
        restorePendingFallback,
        inspectLatestResponseForRun,
        scheduleLatestRunCheck,
        initExec: () => {
          syncHandledFromStorage();
          restorePendingFallback();
          scheduleLatestRunCheck();
        },
        getFallbackCards: () => fallbackCards,
      },
    };
  },
};
