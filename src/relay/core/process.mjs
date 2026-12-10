import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  errorCode,
  findExecutableInPath,
  getEnvValueCaseInsensitive,
  stripMatchingQuotes,
} from "./config.mjs";

export const DEFAULT_GIT_TIMEOUT_MS = 30000;
export const DEFAULT_GIT_MAX_BYTES = 90 * 1024 * 1024;
const POST_TIMEOUT_KILL_GRACE_MS = 3000;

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

function classifyShellKind(shellCommand) {
  const base = path.basename(String(shellCommand ?? "")).toLowerCase();
  if (base === "pwsh" || base === "pwsh.exe" || base === "powershell" || base === "powershell.exe") {
    return "powershell";
  }
  if (base === "cmd" || base === "cmd.exe") {
    return "cmd";
  }
  return "posix";
}

export function resolveExecShell({
  platform = process.platform,
  env = process.env,
  which = null,
  existsSync = fs.existsSync,
} = {}) {
  const whichFn = which ?? ((cmd) => findExecutableInPath(cmd, { env, platform }));
  const explicitRaw = typeof env?.EXEC_SHELL === "string" ? stripMatchingQuotes(env.EXEC_SHELL.trim()) : "";
  if (explicitRaw) {
    const resolved = whichFn(explicitRaw) || explicitRaw;
    const kind = classifyShellKind(resolved);
    const base = path.basename(resolved);
    const label =
      kind === "powershell"
        ? base
        : kind === "cmd"
          ? `${base} /c`
          : `${resolved} -lc`;
    return { command: resolved, kind, label };
  }

  if (platform === "win32") {
    const pwsh = whichFn("pwsh");
    if (pwsh) {
      return { command: pwsh, kind: "powershell", label: "pwsh" };
    }
    const ps = whichFn("powershell.exe") || "powershell.exe";
    return { command: ps, kind: "powershell", label: "powershell.exe" };
  }

  if (platform === "darwin") {
    const loginShell = typeof env?.SHELL === "string" ? env.SHELL.trim() : "";
    const loginBase = path.basename(loginShell).toLowerCase();
    if (loginShell && (loginBase === "zsh" || loginBase === "bash") && existsSync(loginShell)) {
      return { command: loginShell, kind: "posix", label: `${loginShell} -lc` };
    }
    if (existsSync("/bin/zsh")) {
      return { command: "/bin/zsh", kind: "posix", label: "/bin/zsh -lc" };
    }
    return { command: "/bin/bash", kind: "posix", label: "/bin/bash -lc" };
  }

  return { command: "/bin/bash", kind: "posix", label: "/bin/bash -lc" };
}

export function buildPowerShellEncodedScript(command) {
  const lines = [
    "try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}",
    "$OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "if ($env:__GW_CWD) {",
    "  $__gwCwd = $env:__GW_CWD",
    "  Remove-Item Env:__GW_CWD -ErrorAction SilentlyContinue",
    "  Set-Location -LiteralPath $__gwCwd -ErrorAction Stop",
    "  Remove-Variable __gwCwd -ErrorAction SilentlyContinue",
    "}",
    "$global:LASTEXITCODE = 0",
    String(command ?? ""),
    "if (-not $?) {",
    "  if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
    "  exit 1",
    "}",
    "if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
    "exit 0",
  ];
  const script = lines.join("\n");
  return {
    script,
    encoded: Buffer.from(script, "utf16le").toString("base64"),
  };
}

export function buildShellInvocation({ command, cwd, env = process.env, platform = process.platform, which = null, existsSync = fs.existsSync }) {
  const shell = resolveExecShell({ platform, env, which, existsSync });
  const spawnEnv = { ...env };
  const isWin = platform === "win32";

  if (shell.kind === "powershell") {
    if (typeof cwd === "string" && cwd.length > 0) {
      spawnEnv.__GW_CWD = cwd;
    } else {
      delete spawnEnv.__GW_CWD;
    }
    if (isWin) {
      if (!getEnvValueCaseInsensitive(spawnEnv, "PYTHONUTF8", platform)) spawnEnv.PYTHONUTF8 = "1";
      if (!getEnvValueCaseInsensitive(spawnEnv, "PYTHONIOENCODING", platform)) {
        spawnEnv.PYTHONIOENCODING = "utf-8";
      }
    }
    const { encoded } = buildPowerShellEncodedScript(command);
    return {
      shell,
      command: shell.command,
      args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      options: {
        cwd,
        env: spawnEnv,
        detached: !isWin,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    };
  }

  if (shell.kind === "cmd") {
    if (isWin) {
      if (!getEnvValueCaseInsensitive(spawnEnv, "PYTHONUTF8", platform)) spawnEnv.PYTHONUTF8 = "1";
      if (!getEnvValueCaseInsensitive(spawnEnv, "PYTHONIOENCODING", platform)) {
        spawnEnv.PYTHONIOENCODING = "utf-8";
      }
    }
    return {
      shell,
      command: shell.command,
      args: ["/d", "/s", "/c", `"${String(command ?? "")}"`],
      options: {
        cwd,
        env: spawnEnv,
        detached: false,
        windowsHide: true,
        windowsVerbatimArguments: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    };
  }

  // POSIX shell (bash / zsh / Git Bash)
  if (isWin) {
    spawnEnv.CHERE_INVOKING = "1";
    if (!getEnvValueCaseInsensitive(spawnEnv, "PYTHONUTF8", platform)) spawnEnv.PYTHONUTF8 = "1";
    if (!getEnvValueCaseInsensitive(spawnEnv, "PYTHONIOENCODING", platform)) {
      spawnEnv.PYTHONIOENCODING = "utf-8";
    }
  }
  const normalizedCwd =
    typeof cwd === "string" && cwd.length > 0
      ? isWin
        ? cwd.replace(/\\/g, "/")
        : cwd
      : "";
  const effectiveScript = normalizedCwd
    ? `cd -- '${normalizedCwd.replace(/'/g, "'\\''")}' || exit $?\n${command}`
    : command;

  return {
    shell,
    command: shell.command,
    args: ["-lc", effectiveScript],
    options: {
      cwd,
      env: spawnEnv,
      detached: !isWin,
      windowsHide: isWin,
      stdio: ["ignore", "pipe", "pipe"],
    },
  };
}

export function killProcessTree(child, { platform = process.platform, env = process.env } = {}) {
  if (!child || !child.pid) return;
  if (platform === "win32") {
    if (child.exitCode !== null) return;
    const sysRoot = getEnvValueCaseInsensitive(env, "SystemRoot", platform);
    const taskkill = sysRoot
      ? path.win32.join(sysRoot, "System32", "taskkill.exe")
      : "taskkill";
    try {
      const killer = spawn(taskkill, ["/pid", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("error", () => {
        try {
          child.kill();
        } catch {
          /* already exited */
        }
      });
    } catch {
      try {
        child.kill();
      } catch {
        /* already exited */
      }
    }
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    if (child.exitCode !== null) return;
    try {
      child.kill("SIGKILL");
    } catch {
      /* already exited */
    }
  }
}

/**
 * 跨平台执行 Shell 命令：
 * - Linux 默认 `/bin/bash -lc`，macOS 默认登录 Shell（zsh/bash），Windows 默认 PowerShell（pwsh -> powershell.exe），
 *   均可通过 `EXEC_SHELL` 环境变量覆盖；
 * - POSIX 用 `detached` + 负 PID 杀整组，Windows 用 `taskkill /T /F` + 超时兜底防止孙进程锁死；
 * - stdout/stderr 各自最多 maxOutputBytes，超出截断并标记 truncated；
 * - 只返回结构化结果，不抛异常。
 */
export function runShellCommand({
  command,
  cwd,
  timeoutMs = 90000,
  maxOutputBytes = 128 * 1024,
  env = process.env,
  platform = process.platform,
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
    let hardKillTimer = null;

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
      if (hardKillTimer) clearTimeout(hardKillTimer);
      resolve(result(extra));
    };

    const inv = buildShellInvocation({ command, cwd, env, platform });

    let child;
    try {
      child = spawn(inv.command, inv.args, inv.options);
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
      killProcessTree(child, { platform, env });
      hardKillTimer = setTimeout(() => {
        try {
          child.stdout?.destroy();
          child.stderr?.destroy();
        } catch {
          /* ignore */
        }
        finish({ ok: true, exit_code: null, signal: "SIGKILL" });
      }, POST_TIMEOUT_KILL_GRACE_MS);
      hardKillTimer.unref?.();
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
    platform = process.platform,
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

    const isWin = platform === "win32";
    let child;
    try {
      child = spawn("git", args, {
        cwd,
        env: { ...env, GIT_TERMINAL_PROMPT: "0" },
        windowsHide: isWin,
        stdio: [input !== null ? "pipe" : "ignore", "pipe", "pipe"],
      });
    } catch (err) {
      finish({ ok: false, error: "git_spawn_failed", detail: errorCode(err) });
      return;
    }

    const timer = setTimeout(() => {
      killProcessTree(child, { platform, env });
      finish({ ok: false, error: "git_timeout" });
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk) => {
      stdoutLen += chunk.length;
      if (stdoutLen > maxBytes) {
        overflow = true;
        killProcessTree(child, { platform, env });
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
