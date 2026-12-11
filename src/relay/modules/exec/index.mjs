import os from "node:os";
import {
  MAX_ID_BYTES,
  clampInt,
  errorCode,
  expandHomePath,
  parseAllowedRoots,
  resolveDirInsideRoots,
  utf8Bytes,
} from "../../core/config.mjs";
import { decodeUtf8BufferSafe, resolveExecShell, runShellCommand } from "../../core/process.mjs";

export const EXEC_MIN_TIMEOUT_MS = 1000;
export const EXEC_MAX_TIMEOUT_MS = 120000;
export const EXEC_DEFAULT_TIMEOUT_MS = 90000;
export const EXEC_DEFAULT_MAX_OUTPUT_BYTES = 128 * 1024;
export const EXEC_MAX_COMMAND_BYTES = 8 * 1024;

export { decodeUtf8BufferSafe };

export function resolveExecCwd(
  rawCwd,
  {
    defaultCwd,
    allowedRoots,
    platform = process.platform,
    allowNonSystemDrives = false,
    env = process.env,
  } = {},
) {
  const effectiveDefault = defaultCwd ?? os.homedir();
  const effectiveRoots = allowedRoots ?? [effectiveDefault];
  return resolveDirInsideRoots(rawCwd, {
    defaultCwd: effectiveDefault,
    allowedRoots: effectiveRoots,
    platform,
    allowNonSystemDrives,
    env,
  });
}

export default {
  name: "exec",
  order: 10,
  register(ctx) {
    const env = ctx.config.env;
    const platform = ctx.config.platform ?? process.platform;
    const enabled = (env.EXEC_ENABLED ?? "1") !== "0";
    const defaultCwd = expandHomePath(
      env.EXEC_CWD?.trim() || ctx.config.defaultCwd,
      os.homedir(),
      { platform },
    );
    const hasExplicitExecAllowedRoots =
      typeof env.EXEC_ALLOWED_ROOTS === "string" && env.EXEC_ALLOWED_ROOTS.trim().length > 0;
    const allowNonSystemDrives = platform === "win32" && !hasExplicitExecAllowedRoots;
    const allowedRoots = parseAllowedRoots(env.EXEC_ALLOWED_ROOTS, defaultCwd, { platform });
    const timeoutMsDefault = clampInt(
      env.EXEC_TIMEOUT_MS,
      EXEC_MIN_TIMEOUT_MS,
      EXEC_MAX_TIMEOUT_MS,
      EXEC_DEFAULT_TIMEOUT_MS,
    );
    const maxOutputBytes = clampInt(
      env.EXEC_MAX_OUTPUT_BYTES,
      1024,
      1024 * 1024,
      EXEC_DEFAULT_MAX_OUTPUT_BYTES,
    );
    const maxCommandBytes = EXEC_MAX_COMMAND_BYTES;
    const jsonlPath = ctx.config.execJsonlPath;
    const osInfo = `${os.type()} ${os.release()} (${os.arch()})`;
    const shellInfo = resolveExecShell({ platform, env });

    let execBusy = false;

    const getConfig = () => ({
      enabled,
      cwd: defaultCwd,
      allowedRoots: [...allowedRoots],
      timeoutMs: timeoutMsDefault,
      maxTimeoutMs: EXEC_MAX_TIMEOUT_MS,
      maxOutputBytes,
      maxCommandBytes,
      shell: shellInfo.label,
      shellKind: shellInfo.kind,
    });

    ctx.registerService("exec", {
      jsonlPath,
      allowedRoots,
      getConfig,
      runCommand: ({ command, cwd, timeoutMs = timeoutMsDefault }) =>
        runShellCommand({ command, cwd, timeoutMs, maxOutputBytes, env, platform }),
    });

    ctx.registerHealth("exec", () => ({
      enabled,
      endpoint: "/api/exec",
      cwd: defaultCwd,
      allowed_roots: allowedRoots,
      timeout_ms: timeoutMsDefault,
      max_timeout_ms: EXEC_MAX_TIMEOUT_MS,
      max_output_bytes: maxOutputBytes,
      max_command_bytes: maxCommandBytes,
      os: osInfo,
      shell: shellInfo.label,
      shell_kind: shellInfo.kind,
      jsonl: jsonlPath,
      busy: execBusy,
    }));

    ctx.addRoute(
      "POST",
      "/api/exec",
      async (req, res) => {
        if (!enabled) {
          ctx.http.sendJSON(res, 403, { ok: false, error: "exec_disabled" });
          return;
        }
        if (execBusy) {
          ctx.http.sendJSON(res, 409, { ok: false, error: "busy" });
          return;
        }

        const parsed = await ctx.http.readJsonBody(req, ctx.config.maxBodyBytes);
        if (!parsed.ok) {
          ctx.http.sendJSON(res, parsed.status, { ok: false, error: parsed.error });
          return;
        }
        const body = parsed.body;
        const command = typeof body?.command === "string" ? body.command : "";
        if (!command.trim()) {
          ctx.http.sendJSON(res, 400, { ok: false, error: "empty_command" });
          return;
        }
        if (utf8Bytes(command) > maxCommandBytes) {
          ctx.http.sendJSON(res, 400, {
            ok: false,
            error: "command_too_large",
            limit_bytes: maxCommandBytes,
          });
          return;
        }

        const cwdCheck = resolveExecCwd(body?.cwd, {
          defaultCwd,
          allowedRoots,
          platform,
          allowNonSystemDrives,
          env,
        });
        if (!cwdCheck.ok) {
          ctx.log("exec_rejected", { error: cwdCheck.error, cwd: cwdCheck.cwd });
          ctx.http.sendJSON(res, cwdCheck.status, {
            ok: false,
            error: cwdCheck.error,
            cwd: cwdCheck.cwd,
            ...(cwdCheck.allowed_roots ? { allowed_roots: cwdCheck.allowed_roots } : {}),
          });
          return;
        }

        const cwd = cwdCheck.cwd;
        const timeoutMs = clampInt(
          body?.timeout_ms,
          EXEC_MIN_TIMEOUT_MS,
          EXEC_MAX_TIMEOUT_MS,
          timeoutMsDefault,
        );
        const conversationId =
          typeof body?.conversation_id === "string"
            ? body.conversation_id.slice(0, MAX_ID_BYTES)
            : null;
        const turnId =
          typeof body?.turn_id === "string" ? body.turn_id.slice(0, MAX_ID_BYTES) : null;
        const blockIndex = Number.isInteger(body?.block_index) ? body.block_index : null;

        // await readBody 之后再次原子校验，防止并发请求穿透前置检查
        if (execBusy) {
          ctx.http.sendJSON(res, 409, { ok: false, error: "busy" });
          return;
        }

        execBusy = true;
        ctx.log("exec_started", {
          command_head: command.slice(0, 200),
          cwd,
          timeout_ms: timeoutMs,
          conversation_id: conversationId,
          turn_id: turnId,
        });

        let result;
        try {
          result = await runShellCommand({ command, cwd, timeoutMs, maxOutputBytes, env, platform });
        } finally {
          execBusy = false;
        }

        ctx.log("exec_finished", {
          ok: result.ok !== false,
          exit_code: result.exit_code ?? null,
          timed_out: result.timed_out === true,
          duration_ms: result.duration_ms,
          stdout_bytes: result.stdout_bytes ?? 0,
          stderr_bytes: result.stderr_bytes ?? 0,
          truncated: result.truncated === true,
        });

        try {
          await ctx.storage.appendJsonl(jsonlPath, {
            received_at: new Date().toISOString(),
            command,
            cwd,
            timeout_ms: timeoutMs,
            conversation_id: conversationId,
            turn_id: turnId,
            block_index: blockIndex,
            exit_code: result.exit_code ?? null,
            signal: result.signal ?? null,
            timed_out: result.timed_out === true,
            duration_ms: result.duration_ms,
            stdout_bytes: result.stdout_bytes ?? 0,
            stderr_bytes: result.stderr_bytes ?? 0,
            truncated: result.truncated === true,
            stdout: result.stdout ?? "",
            stderr: result.stderr ?? "",
            error: result.ok === false ? result.error : null,
          });
        } catch (err) {
          ctx.log("exec_jsonl_append_failed", { error: errorCode(err) });
        }

        ctx.http.sendJSON(res, 200, {
          ok: result.ok !== false,
          cwd,
          max_output_bytes: maxOutputBytes,
          ...result,
        });
      },
      { auth: true },
    );
  },
};
