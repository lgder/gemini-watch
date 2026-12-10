import { spawn } from "node:child_process";
import { errorCode } from "./config.mjs";

export const DEFAULT_GIT_TIMEOUT_MS = 30000;
export const DEFAULT_GIT_MAX_BYTES = 90 * 1024 * 1024;

export function decodeUtf8BufferSafe(buf, trimIncompleteTail = false) {
  if (!buf || buf.length === 0) return "";
  if (!trimIncompleteTail) return buf.toString("utf8");
  let end = buf.length;
  // 最多回退 3 字节寻找最后一个完整 UTF-8 字符的起始字节
  let back = 0;
  while (end > 0 && back < 3 && (buf[end - 1] & 0xc0) === 0x80) {
    end -= 1;
    back += 1;
  }
  if (end > 0) {
    const lead = buf[end - 1];
    let expectedLen = 1;
    if ((lead & 0xe0) === 0xc0) expectedLen = 2;
    else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
    else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
    if (buf.length - (end - 1) < expectedLen) {
      end -= 1;
    } else {
      end = buf.length;
    }
  }
  return buf.subarray(0, end).toString("utf8");
}

/**
 * 跑一条 bash -lc 命令：
 * - `detached` 让子进程成为新进程组，超时时杀整组，避免留下孙子进程；
 * - 若提供 cwd，在 login shell 加载 profile 后显式 `cd -- <cwd>` 防止 profile 改写工作目录；
 * - stdout/stderr 各自最多 maxOutputBytes，超出截断并标记 truncated；
 * - 只返回结构化结果，不抛异常。
 */
export function runShellCommand({
  command,
  cwd,
  timeoutMs = 90000,
  maxOutputBytes = 128 * 1024,
  env = process.env,
}) {
  return new Promise((resolve) => {
    const startedMs = Date.now();
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let settled = false;

    const result = (extra) => ({
      duration_ms: Date.now() - startedMs,
      stdout: decodeUtf8BufferSafe(Buffer.concat(stdoutChunks), stdoutTruncated),
      stderr: decodeUtf8BufferSafe(Buffer.concat(stderrChunks), stderrTruncated),
      stdout_bytes: stdoutBytes,
      stderr_bytes: stderrBytes,
      truncated: stdoutTruncated || stderrTruncated,
      timed_out: timedOut,
      ...extra,
    });
    const finish = (extra) => {
      if (settled) return;
      settled = true;
      resolve(result(extra));
    };

    const effectiveScript =
      typeof cwd === "string" && cwd.length > 0
        ? `cd -- '${cwd.replace(/'/g, "'\\''")}' || exit $?\n${command}`
        : command;

    let child;
    try {
      child = spawn("/bin/bash", ["-lc", effectiveScript], {
        cwd,
        env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      finish({ ok: false, error: "spawn_failed", detail: errorCode(err) });
      return;
    }

    const collect = (stream, chunk) => {
      const used = stream === "stdout" ? stdoutBytes : stderrBytes;
      const remaining = maxOutputBytes - used;
      if (remaining <= 0) {
        if (stream === "stdout") stdoutTruncated = true;
        else stderrTruncated = true;
        return;
      }
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      if (stream === "stdout") {
        stdoutChunks.push(slice);
        stdoutBytes += slice.length;
        if (slice.length < chunk.length) stdoutTruncated = true;
      } else {
        stderrChunks.push(slice);
        stderrBytes += slice.length;
        if (slice.length < chunk.length) stderrTruncated = true;
      }
    };
    child.stdout.on("data", (chunk) => collect("stdout", chunk));
    child.stderr.on("data", (chunk) => collect("stderr", chunk));

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          /* 已退出 */
        }
      }
    }, timeoutMs);
    timer.unref?.();

    child.on("error", (err) => {
      clearTimeout(timer);
      finish({ ok: false, error: "spawn_failed", detail: errorCode(err) });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      finish({ ok: true, exit_code: code, signal: signal ?? null });
    });
  });
}

export function runGitBuffer(
  args,
  {
    cwd,
    input = null,
    timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
    maxBytes = DEFAULT_GIT_MAX_BYTES,
    env = process.env,
  } = {},
) {
  return new Promise((resolve) => {
    let settled = false;
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    let overflow = false;

    const finish = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    let child;
    try {
      child = spawn("git", args, {
        cwd,
        env: { ...env, GIT_TERMINAL_PROMPT: "0" },
        stdio: [input !== null ? "pipe" : "ignore", "pipe", "pipe"],
      });
    } catch (err) {
      finish({ ok: false, error: "git_spawn_failed", detail: errorCode(err) });
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      finish({ ok: false, error: "git_timeout" });
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk) => {
      stdoutLen += chunk.length;
      if (stdoutLen > maxBytes) {
        overflow = true;
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk) => {
      if (stderrLen < 16384) {
        stderrChunks.push(chunk);
        stderrLen += chunk.length;
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      finish({ ok: false, error: "git_error", detail: errorCode(err) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (overflow) {
        finish({ ok: false, error: "archive_too_large" });
        return;
      }
      finish({
        ok: code === 0,
        code,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString("utf8").trim(),
      });
    });

    if (input !== null) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
  });
}
