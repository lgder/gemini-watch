#!/usr/bin/env node
/**
 * gemini-watch 跨平台后台服务安装器（幂等，重复执行安全）
 *
 *   node scripts/install.mjs                构建用户脚本、安装/重启本机后台服务并校验 /health（Windows 默认不开机自启）
 *   node scripts/install.mjs --autostart    （Windows）启用当前用户登录开机自启计划任务（LogonTrigger）
 *   node scripts/install.mjs --no-autostart （Windows）显式关闭开机自启，仅注册按需后台任务（默认行为）
 *   node scripts/install.mjs --migrate      （Linux）若旧 chatgpt-watch-relay.service 仍在运行或启用，先停用再安装
 *   node scripts/install.mjs --dry-run      仅打印将执行的操作，不改动磁盘或系统服务
 *   node scripts/install.mjs --no-build     跳过构建 dist/gemini-watch.user.js（已存在时）
 *   node scripts/install.mjs --uninstall    停止并卸载后台服务（保留用户脚本与状态数据）
 *
 * 支持平台：
 *   - Linux:   systemd --user (~/.config/systemd/user/gemini-watch-relay.service)
 *   - macOS:   launchd (~/Library/LaunchAgents/local.gemini-watch.relay.plist)
 *   - Windows: Task Scheduler (gemini-watch-relay + conhost.exe --headless + relay-supervisor.mjs)
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_PORT,
  getEnvValueCaseInsensitive,
  pathKey,
  realpathOrResolved,
  resolveStateDir,
} from "../src/relay/core/config.mjs";

const ENTRY_PATH = fileURLToPath(import.meta.url);
export const REPO_ROOT = path.resolve(path.dirname(ENTRY_PATH), "..");
export const LINUX_UNIT_NAME = "gemini-watch-relay.service";
export const LINUX_LEGACY_UNIT_NAME = "chatgpt-watch-relay.service";
export const MACOS_LAUNCHD_LABEL = "local.gemini-watch.relay";
export const WINDOWS_TASK_NAME = "gemini-watch-relay";

const HELP_TEXT = `gemini-watch 跨平台安装脚本（Linux systemd / macOS launchd / Windows Task Scheduler）

用法:
  node scripts/install.mjs [选项]

选项:
  --autostart     （Windows）启用当前用户登录开机自启（Task Scheduler LogonTrigger）
  --no-autostart  （Windows）不开机自启，仅注册按需后台任务并立即启动（默认）
  --dry-run       仅打印操作计划，不修改文件或系统服务
  --uninstall     停止并卸载后台服务（保留状态目录与用户数据）
  --migrate       （Linux）停用并禁用旧 chatgpt-watch-relay.service 后再安装
  --no-build      若 dist/gemini-watch.user.js 已存在则跳过构建
  -h, --help      显示本帮助

环境变量:
  PORT                   Relay 监听端口（默认 8710）
  EXEC_ENABLED           是否启用 # run（默认 1，设为 0 关闭）
  EXEC_SHELL             覆盖 # run 默认 Shell（如 bash / pwsh / powershell.exe）
  GEMINI_WATCH_STATE_DIR 覆盖状态目录路径
`;

export function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    dryRun: false,
    uninstall: false,
    migrate: false,
    noBuild: false,
    autostart: null,
    help: false,
  };
  for (const arg of argv) {
    if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--uninstall") opts.uninstall = true;
    else if (arg === "--migrate") opts.migrate = true;
    else if (arg === "--no-build") opts.noBuild = true;
    else if (arg === "--autostart") opts.autostart = true;
    else if (arg === "--no-autostart") opts.autostart = false;
    else if (arg === "-h" || arg === "--help") opts.help = true;
    else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return opts;
}

export function escapeSystemdValue(value) {
  const escaped = String(value ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/%/g, "%%");
  return `"${escaped}"`;
}

export function escapeXml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function encodeUtf16LeWithBom(text) {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(String(text ?? ""), "utf16le")]);
}

function dedupePathSegments(segments, delimiter) {
  const seen = new Set();
  const out = [];
  for (const seg of segments) {
    const trimmed = String(seg ?? "").trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.join(delimiter);
}

export function renderSystemdUnit({
  nodePath,
  repoRoot,
  port = DEFAULT_PORT,
  execEnabled = "1",
  execShell = "",
  stateDir = "",
  extraRelayModules = "",
  envPath = "",
}) {
  const relayEntry = path.posix.join(repoRoot, "src", "relay", "index.mjs");
  const readmeDoc = path.posix.join(repoRoot, "README.md").replace(/%/g, "%%");
  const nodeBinDir = path.posix.dirname(nodePath);
  const pathParts = [
    nodeBinDir,
    ...(envPath ? envPath.split(":") : []),
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ];
  const mergedPath = dedupePathSegments(pathParts, ":");

  const envLines = [
    `Environment=${escapeSystemdValue(`PORT=${port}`)}`,
    `Environment=${escapeSystemdValue(`EXEC_ENABLED=${execEnabled}`)}`,
    `Environment=${escapeSystemdValue(`PATH=${mergedPath}`)}`,
  ];
  if (execShell) {
    envLines.push(`Environment=${escapeSystemdValue(`EXEC_SHELL=${execShell}`)}`);
  }
  if (stateDir) {
    envLines.push(`Environment=${escapeSystemdValue(`GEMINI_WATCH_STATE_DIR=${stateDir}`)}`);
  }
  if (extraRelayModules) {
    envLines.push(
      `Environment=${escapeSystemdValue(`GEMINI_WATCH_EXTRA_RELAY_MODULES=${extraRelayModules}`)}`,
    );
  }

  return [
    "# gemini-watch relay (systemd user unit, generated by scripts/install.mjs)",
    "[Unit]",
    "Description=gemini-watch relay (Gemini Web local companion service)",
    `Documentation=file://${readmeDoc}`,
    "StartLimitIntervalSec=60",
    "StartLimitBurst=5",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${String(repoRoot ?? "").replace(/%/g, "%%")}`,
    `ExecStart=${escapeSystemdValue(nodePath)} ${escapeSystemdValue(relayEntry)}`,
    ...envLines,
    "Restart=on-failure",
    "RestartSec=2",
    "TimeoutStopSec=10",
    "StandardOutput=journal",
    "StandardError=journal",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function renderLaunchdPlist({
  nodePath,
  repoRoot,
  stateDir,
  homeDir,
  port = DEFAULT_PORT,
  execEnabled = "1",
  execShell = "",
  extraRelayModules = "",
  envPath = "",
  shell = "",
}) {
  const relayEntry = path.posix.join(repoRoot, "src", "relay", "index.mjs");
  const logPath = path.posix.join(stateDir, "relay.log");
  const nodeBinDir = path.posix.dirname(nodePath);
  const mergedPath = dedupePathSegments(
    [
      nodeBinDir,
      ...(envPath ? envPath.split(":") : []),
      "/opt/homebrew/bin",
      "/opt/homebrew/sbin",
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ],
    ":",
  );

  const envEntries = [
    ["HOME", homeDir],
    ["PATH", mergedPath],
    ["PORT", String(port)],
    ["EXEC_ENABLED", String(execEnabled)],
    ["GEMINI_WATCH_STATE_DIR", stateDir],
  ];
  if (execShell) envEntries.push(["EXEC_SHELL", execShell]);
  if (extraRelayModules) {
    envEntries.push(["GEMINI_WATCH_EXTRA_RELAY_MODULES", extraRelayModules]);
  }
  if (shell) envEntries.push(["SHELL", shell]);

  const envXml = envEntries
    .map(([k, v]) => `    <key>${escapeXml(k)}</key>\n    <string>${escapeXml(v)}</string>`)
    .join("\n");

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${escapeXml(MACOS_LAUNCHD_LABEL)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    `    <string>${escapeXml(nodePath)}</string>`,
    `    <string>${escapeXml(relayEntry)}</string>`,
    "  </array>",
    "  <key>WorkingDirectory</key>",
    `  <string>${escapeXml(repoRoot)}</string>`,
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    envXml,
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <dict>",
    "    <key>SuccessfulExit</key>",
    "    <false/>",
    "  </dict>",
    "  <key>ThrottleInterval</key>",
    "  <integer>2</integer>",
    "  <key>StandardOutPath</key>",
    `  <string>${escapeXml(logPath)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${escapeXml(logPath)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

export function renderWindowsSupervisorScript({
  nodePath,
  relayEntry,
  stateDir,
  port = DEFAULT_PORT,
  execEnabled = "1",
  execShell = "",
  extraRelayModules = "",
}) {
  const cfg = {
    nodePath,
    relayEntry,
    stateDir,
    port: String(port),
    execEnabled: String(execEnabled),
    execShell: String(execShell || ""),
    extraRelayModules: String(extraRelayModules || ""),
  };
  return `// Auto-generated by gemini-watch scripts/install.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const CFG = ${JSON.stringify(cfg, null, 2)};
const LOG_PATH = path.join(CFG.stateDir, "relay.log");
const LOG_BACKUP_PATH = path.join(CFG.stateDir, "relay.log.1");
const SUPERVISOR_PID_PATH = path.join(CFG.stateDir, "supervisor.pid");
const MAX_LOG_BYTES = 5 * 1024 * 1024;

let stopping = false;
let child = null;
let restartTimer = null;
let backoffMs = 2000;

function writeSupervisorPid() {
  try {
    fs.mkdirSync(CFG.stateDir, { recursive: true });
    fs.writeFileSync(
      SUPERVISOR_PID_PATH,
      JSON.stringify({ pid: process.pid, started_at: new Date().toISOString(), entry: "relay-supervisor.mjs" }, null, 2) + "\\n",
      "utf8",
    );
  } catch {
    /* ignore */
  }
}

function removeSupervisorPid() {
  try {
    const parsed = JSON.parse(fs.readFileSync(SUPERVISOR_PID_PATH, "utf8"));
    if (parsed?.pid === process.pid) fs.rmSync(SUPERVISOR_PID_PATH, { force: true });
  } catch {
    /* ignore */
  }
}

function rotateLogIfNeeded() {
  try {
    const st = fs.statSync(LOG_PATH);
    if (st.size >= MAX_LOG_BYTES) {
      try { fs.rmSync(LOG_BACKUP_PATH, { force: true }); } catch {}
      fs.renameSync(LOG_PATH, LOG_BACKUP_PATH);
    }
  } catch {
    /* non-fatal if missing or locked */
  }
}

function launch() {
  if (stopping) return;
  fs.mkdirSync(CFG.stateDir, { recursive: true });
  rotateLogIfNeeded();

  let logFd = null;
  const startedAt = Date.now();
  const childEnv = {
    ...process.env,
    PORT: CFG.port,
    EXEC_ENABLED: CFG.execEnabled,
    GEMINI_WATCH_STATE_DIR: CFG.stateDir,
  };
  if (CFG.execShell) childEnv.EXEC_SHELL = CFG.execShell;
  if (CFG.extraRelayModules) childEnv.GEMINI_WATCH_EXTRA_RELAY_MODULES = CFG.extraRelayModules;

  try {
    logFd = fs.openSync(LOG_PATH, "a");
    child = spawn(CFG.nodePath, [CFG.relayEntry], {
      cwd: path.resolve(path.dirname(CFG.relayEntry), "..", ".."),
      env: childEnv,
      windowsHide: true,
      stdio: ["ignore", logFd, logFd],
    });
  } catch {
    if (logFd !== null) {
      try { fs.closeSync(logFd); } catch {}
    }
    if (!stopping) {
      restartTimer = setTimeout(launch, backoffMs);
      backoffMs = Math.min(30000, backoffMs * 2);
    }
    return;
  } finally {
    if (logFd !== null) {
      try { fs.closeSync(logFd); } catch {}
    }
  }

  let settled = false;
  const scheduleRestart = () => {
    if (settled || stopping) return;
    settled = true;
    child = null;
    if (Date.now() - startedAt > 30000) backoffMs = 2000;
    if (restartTimer) clearTimeout(restartTimer);
    restartTimer = setTimeout(launch, backoffMs);
    backoffMs = Math.min(30000, backoffMs * 2);
  };

  child.on("close", (code) => {
    if (stopping || code === 0) {
      if (!settled) {
        settled = true;
        child = null;
      }
      removeSupervisorPid();
      process.exit(code ?? 0);
      return;
    }
    scheduleRestart();
  });

  child.on("error", () => {
    scheduleRestart();
  });
}

function shutdown() {
  if (stopping) return;
  stopping = true;
  if (restartTimer) clearTimeout(restartTimer);
  if (child && child.exitCode === null) {
    try { child.kill(); } catch {}
  }
  removeSupervisorPid();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("exit", removeSupervisorPid);

writeSupervisorPid();
launch();
`;
}

export function renderWindowsTaskXml({
  nodePath,
  supervisorPath,
  repoRoot,
  userId,
  systemRoot = "C:\\Windows",
  autostart = false,
}) {
  const conhost = path.win32.join(systemRoot || "C:\\Windows", "System32", "conhost.exe");
  const args = `--headless "${nodePath}" "${supervisorPath}"`;
  const triggerLines = autostart
    ? [
        "  <Triggers>",
        "    <LogonTrigger>",
        "      <Enabled>true</Enabled>",
        `      <UserId>${escapeXml(userId)}</UserId>`,
        "    </LogonTrigger>",
        "  </Triggers>",
      ]
    : ["  <Triggers />"];
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <RegistrationInfo>",
    "    <Description>gemini-watch relay (Gemini Web local companion service)</Description>",
    "  </RegistrationInfo>",
    ...triggerLines,
    "  <Principals>",
    '    <Principal id="Author">',
    `      <UserId>${escapeXml(userId)}</UserId>`,
    "      <LogonType>InteractiveToken</LogonType>",
    "      <RunLevel>LeastPrivilege</RunLevel>",
    "    </Principal>",
    "  </Principals>",
    "  <Settings>",
    "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "    <AllowHardTerminate>true</AllowHardTerminate>",
    "    <StartWhenAvailable>true</StartWhenAvailable>",
    "    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>",
    "    <AllowStartOnDemand>true</AllowStartOnDemand>",
    "    <Enabled>true</Enabled>",
    "    <Hidden>true</Hidden>",
    "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
    "    <Priority>7</Priority>",
    "    <RestartOnFailure>",
    "      <Interval>PT1M</Interval>",
    "      <Count>999</Count>",
    "    </RestartOnFailure>",
    "  </Settings>",
    '  <Actions Context="Author">',
    "    <Exec>",
    `      <Command>${escapeXml(conhost)}</Command>`,
    `      <Arguments>${escapeXml(args)}</Arguments>`,
    `      <WorkingDirectory>${escapeXml(repoRoot)}</WorkingDirectory>`,
    "    </Exec>",
    "  </Actions>",
    "</Task>",
    "",
  ].join("\r\n");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function checkHealthOnce(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: "127.0.0.1", port, path: "/health", timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          if (res.statusCode !== 200) {
            resolve(null);
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            resolve(parsed?.ok ? parsed : null);
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.on("error", () => resolve(null));
  });
}

async function waitForHealth(port, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const data = await checkHealthOnce(port);
    if (data) return data;
    await sleep(250);
  }
  return null;
}

async function waitForHealthDown(port, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const data = await checkHealthOnce(port, 600);
    if (!data) return true;
    await sleep(200);
  }
  return false;
}

function runCmd(cmd, args, { dryRun = false, allowFail = false, capture = false } = {}) {
  const printable = [cmd, ...args].join(" ");
  if (dryRun) {
    console.log(`[dry-run] ${printable}`);
    return { status: 0, stdout: "", stderr: "" };
  }
  const res = spawnSync(cmd, args, {
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
    windowsHide: process.platform === "win32",
  });
  if (res.error) {
    if (allowFail) return { status: 1, stdout: "", stderr: String(res.error.message || res.error) };
    throw res.error;
  }
  if (res.status !== 0 && !allowFail) {
    const detail = capture && res.stderr ? `\n${res.stderr.trim()}` : "";
    throw new Error(`命令执行失败 (exit=${res.status}): ${printable}${detail}`);
  }
  return res;
}

function resolveWindowsUserId(env = process.env) {
  const res = spawnSync("whoami", ["/user", "/fo", "csv", "/nh"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.status === 0 && res.stdout) {
    const matches = [...res.stdout.trim().matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    const sid = matches.find((v) => /^S-1-/i.test(v));
    if (sid) return sid;
  }
  const domain = env.USERDOMAIN || env.COMPUTERNAME || "";
  const user = env.USERNAME || os.userInfo().username;
  return domain ? `${domain}\\${user}` : user;
}

function stopVerifiedWindowsPid(pidFilePath, expectedFragment, dryRun) {
  if (!fs.existsSync(pidFilePath)) return;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(pidFilePath, "utf8"));
  } catch {
    return;
  }
  const pid = Number(parsed?.pid);
  if (!Number.isInteger(pid) || pid <= 0) return;

  if (dryRun) {
    console.log(`[dry-run] verify & stop PID ${pid} from ${pidFilePath}`);
    return;
  }

  const probe = spawnSync(
    "powershell.exe",
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p) { Write-Output ($p.Name + "|" + $p.CommandLine) }`,
    ],
    { encoding: "utf8", windowsHide: true },
  );
  const out = String(probe.stdout || "")
    .trim()
    .toLowerCase();
  if (out.includes("node") && out.includes(expectedFragment.toLowerCase())) {
    const sysRoot = getEnvValueCaseInsensitive(process.env, "SystemRoot", "win32");
    const taskkill = sysRoot ? path.win32.join(sysRoot, "System32", "taskkill.exe") : "taskkill";
    runCmd(taskkill, ["/PID", String(pid), "/T", "/F"], {
      dryRun: false,
      allowFail: true,
      capture: true,
    });
  }
}

async function installLinux({ opts, port, execEnabled, execShell, stateDir, extraRelayModules }) {
  const unitDst = path.join(os.homedir(), ".config", "systemd", "user", LINUX_UNIT_NAME);

  if (!opts.dryRun) {
    const probe = runCmd("systemctl", ["--user", "show-environment"], {
      allowFail: true,
      capture: true,
    });
    if (probe.status !== 0) {
      throw new Error(
        "当前环境不可用 systemd --user（如容器或未启用 systemd 的 WSL）。请直接运行 `pnpm start` 前台启动 relay。",
      );
    }
  }

  if (opts.uninstall) {
    runCmd("systemctl", ["--user", "disable", "--now", LINUX_UNIT_NAME], {
      dryRun: opts.dryRun,
      allowFail: true,
    });
    if (opts.dryRun) {
      console.log(`[dry-run] rm -f ${unitDst}`);
    } else {
      fs.rmSync(unitDst, { force: true });
    }
    runCmd("systemctl", ["--user", "daemon-reload"], { dryRun: opts.dryRun, allowFail: true });
    console.log("已卸载 Linux systemd relay unit（用户脚本与状态数据未动）");
    return;
  }

  // 检测旧版 chatgpt-watch-relay.service（运行中或已启用均需处理）
  if (!opts.dryRun) {
    const legacyActive =
      runCmd("systemctl", ["--user", "is-active", "--quiet", LINUX_LEGACY_UNIT_NAME], {
        allowFail: true,
        capture: true,
      }).status === 0;
    const legacyEnabled =
      runCmd("systemctl", ["--user", "is-enabled", "--quiet", LINUX_LEGACY_UNIT_NAME], {
        allowFail: true,
        capture: true,
      }).status === 0;
    if (legacyActive || legacyEnabled) {
      if (opts.migrate) {
        console.log(`检测到旧服务 ${LINUX_LEGACY_UNIT_NAME}，正在停用并禁用...`);
        runCmd("systemctl", ["--user", "disable", "--now", LINUX_LEGACY_UNIT_NAME], {
          allowFail: true,
        });
      } else {
        throw new Error(
          `旧服务 ${LINUX_LEGACY_UNIT_NAME} 仍在运行或已启用，可能占用 127.0.0.1:${port}。\n` +
            `请先执行: systemctl --user disable --now ${LINUX_LEGACY_UNIT_NAME}\n` +
            `或直接运行: node scripts/install.mjs --migrate`,
        );
      }
    }
  } else if (opts.migrate) {
    console.log(`[dry-run] systemctl --user disable --now ${LINUX_LEGACY_UNIT_NAME}`);
  }

  const unitContent = renderSystemdUnit({
    nodePath: process.execPath,
    repoRoot: REPO_ROOT,
    port,
    execEnabled,
    execShell,
    stateDir: process.env.GEMINI_WATCH_STATE_DIR ? stateDir : "",
    extraRelayModules,
    envPath: process.env.PATH || "",
  });

  if (opts.dryRun) {
    console.log(`[dry-run] write ${unitDst}`);
  } else {
    fs.mkdirSync(path.dirname(unitDst), { recursive: true });
    fs.writeFileSync(unitDst, unitContent, "utf8");
  }

  runCmd("systemctl", ["--user", "daemon-reload"], { dryRun: opts.dryRun });
  runCmd("systemctl", ["--user", "enable", LINUX_UNIT_NAME], { dryRun: opts.dryRun });
  runCmd("systemctl", ["--user", "restart", LINUX_UNIT_NAME], { dryRun: opts.dryRun });

  if (!opts.dryRun) {
    const health = await waitForHealth(port, 10000);
    if (!health) {
      throw new Error(
        `relay 未在 10s 内就绪，查看日志: journalctl --user -u ${LINUX_UNIT_NAME} -n 50`,
      );
    }
    printSuccess(port, health.pid);
  }
}

async function installMacOS({ opts, port, execEnabled, execShell, stateDir, extraRelayModules }) {
  const homeDir = os.homedir();
  const agentsDir = path.join(homeDir, "Library", "LaunchAgents");
  const plistPath = path.join(agentsDir, `${MACOS_LAUNCHD_LABEL}.plist`);
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const domain = `gui/${uid}`;
  const serviceTarget = `${domain}/${MACOS_LAUNCHD_LABEL}`;

  const unloadLaunchAgent = async () => {
    runCmd("launchctl", ["bootout", serviceTarget], {
      dryRun: opts.dryRun,
      allowFail: true,
      capture: true,
    });
    if (opts.dryRun) return;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const check = runCmd("launchctl", ["print", serviceTarget], {
        allowFail: true,
        capture: true,
      });
      if (check.status !== 0) break;
      await sleep(150);
    }
  };

  if (opts.uninstall) {
    await unloadLaunchAgent();
    if (opts.dryRun) {
      console.log(`[dry-run] rm -f ${plistPath}`);
    } else {
      fs.rmSync(plistPath, { force: true });
    }
    console.log("已卸载 macOS LaunchAgent（用户脚本与状态数据未动）");
    return;
  }

  const plistXml = renderLaunchdPlist({
    nodePath: process.execPath,
    repoRoot: REPO_ROOT,
    stateDir,
    homeDir,
    port,
    execEnabled,
    execShell,
    extraRelayModules,
    envPath: process.env.PATH || "",
    shell: process.env.SHELL || "",
  });

  if (opts.dryRun) {
    console.log(`[dry-run] mkdir -p ${agentsDir} ${stateDir}`);
    console.log(`[dry-run] write ${plistPath}`);
  } else {
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(plistPath, plistXml, "utf8");
  }

  await unloadLaunchAgent();
  runCmd("launchctl", ["enable", serviceTarget], { dryRun: opts.dryRun, allowFail: true });
  runCmd("launchctl", ["bootstrap", domain, plistPath], { dryRun: opts.dryRun });
  runCmd("launchctl", ["kickstart", "-k", serviceTarget], { dryRun: opts.dryRun });

  if (!opts.dryRun) {
    const health = await waitForHealth(port, 10000);
    if (!health) {
      throw new Error(`relay 未在 10s 内就绪，请查看日志: ${path.join(stateDir, "relay.log")}`);
    }
    printSuccess(port, health.pid);
  }
}

async function installWindows({ opts, port, execEnabled, execShell, stateDir, extraRelayModules }) {
  const supervisorPath = path.join(stateDir, "relay-supervisor.mjs");
  const supervisorPidPath = path.join(stateDir, "supervisor.pid");
  const relayPidPath = path.join(stateDir, "relay.pid");
  const xmlTmpPath = path.join(stateDir, `task-${process.pid}.xml`);
  const relayEntry = path.join(REPO_ROOT, "src", "relay", "index.mjs");

  const stopExisting = async () => {
    runCmd("schtasks", ["/End", "/TN", WINDOWS_TASK_NAME], {
      dryRun: opts.dryRun,
      allowFail: true,
      capture: true,
    });
    // 先停 supervisor 再停 relay，避免 supervisor 误判崩溃立刻拉起新进程
    stopVerifiedWindowsPid(supervisorPidPath, "relay-supervisor.mjs", opts.dryRun);
    stopVerifiedWindowsPid(relayPidPath, "index.mjs", opts.dryRun);
    if (!opts.dryRun) {
      await waitForHealthDown(port, 5000);
    }
  };

  if (opts.uninstall) {
    await stopExisting();
    runCmd("schtasks", ["/Delete", "/TN", WINDOWS_TASK_NAME, "/F"], {
      dryRun: opts.dryRun,
      allowFail: true,
    });
    if (opts.dryRun) {
      console.log(`[dry-run] rm -f ${supervisorPath}`);
    } else {
      fs.rmSync(supervisorPath, { force: true });
    }
    console.log("已卸载 Windows 计划任务 gemini-watch-relay（用户脚本与状态数据未动）");
    return;
  }

  await stopExisting();

  const supervisorCode = renderWindowsSupervisorScript({
    nodePath: process.execPath,
    relayEntry,
    stateDir,
    port,
    execEnabled,
    execShell,
    extraRelayModules,
  });
  const userId = opts.dryRun
    ? `${process.env.USERDOMAIN || "LOCAL"}\\${process.env.USERNAME || "USER"}`
    : resolveWindowsUserId();
  const autostart = opts.autostart === true;
  const sysRoot = getEnvValueCaseInsensitive(process.env, "SystemRoot", "win32") || "C:\\Windows";
  const taskXml = renderWindowsTaskXml({
    nodePath: process.execPath,
    supervisorPath,
    repoRoot: REPO_ROOT,
    userId,
    systemRoot: sysRoot,
    autostart,
  });

  if (opts.dryRun) {
    console.log(`[dry-run] mkdir -p ${stateDir}`);
    console.log(`[dry-run] write ${supervisorPath}`);
    console.log(
      `[dry-run] write UTF-16LE XML ${xmlTmpPath} (autostart=${autostart ? "enabled" : "disabled"})`,
    );
  } else {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(supervisorPath, supervisorCode, "utf8");
    fs.writeFileSync(xmlTmpPath, encodeUtf16LeWithBom(taskXml));
  }

  try {
    runCmd("schtasks", ["/Create", "/TN", WINDOWS_TASK_NAME, "/XML", xmlTmpPath, "/F"], {
      dryRun: opts.dryRun,
    });
  } finally {
    if (!opts.dryRun) {
      fs.rmSync(xmlTmpPath, { force: true });
    }
  }

  runCmd("schtasks", ["/Run", "/TN", WINDOWS_TASK_NAME], { dryRun: opts.dryRun });

  if (!opts.dryRun) {
    const health = await waitForHealth(port, 10000);
    if (!health) {
      throw new Error(`relay 未在 10s 内就绪，请查看日志: ${path.join(stateDir, "relay.log")}`);
    }
    printSuccess(port, health.pid, { autostart });
  }
}

function printSuccess(port, pid, { autostart } = {}) {
  console.log(`relay 已启动${pid ? ` (PID ${pid})` : ""}`);
  if (typeof autostart === "boolean") {
    console.log(
      `开机自启:    ${
        autostart
          ? "已开启（当前用户登录时自动启动）"
          : "未开启（默认，重启后需手动运行 pnpm start 或 pnpm run install-service；如需开机自启请加 --autostart）"
      }`,
    );
  }
  console.log(`health:      http://127.0.0.1:${port}/health`);
  console.log("Tampermonkey 扩展安装（若浏览器尚未安装）:");
  console.log("  官网:      https://www.tampermonkey.net/");
  console.log(
    "  Chrome:    https://chromewebstore.google.com/detail/tampermonkey/dhdgffkkebhmkfjojejmpbldmpobfkfo",
  );
  console.log(
    "  Edge:      https://microsoftedge.microsoft.com/addons/detail/tampermonkey/iikmkjmpaadaobahmlepeloendndfphd",
  );
  console.log("  Firefox:   https://addons.mozilla.org/firefox/addon/tampermonkey/");
  console.log("本机服务用户脚本安装/更新（在浏览器打开，Tampermonkey 会拦截安装）:");
  console.log(`  http://127.0.0.1:${port}/gemini-watch.user.js`);
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    console.log(HELP_TEXT);
    return;
  }

  const relayEntry = path.join(REPO_ROOT, "src", "relay", "index.mjs");
  if (!fs.existsSync(relayEntry)) {
    throw new Error(`缺少 ${relayEntry}`);
  }

  const port = Number(process.env.PORT ?? DEFAULT_PORT);
  const execEnabled = process.env.EXEC_ENABLED ?? "1";
  const execShell = (process.env.EXEC_SHELL ?? "").trim();
  const stateDir = resolveStateDir(process.env);
  const extraRelayModules = (process.env.GEMINI_WATCH_EXTRA_RELAY_MODULES ?? "").trim();

  if (!opts.uninstall) {
    const distFile = path.join(REPO_ROOT, "dist", "gemini-watch.user.js");
    if (!opts.noBuild || !fs.existsSync(distFile)) {
      console.log("正在构建 dist/gemini-watch.user.js...");
      runCmd(process.execPath, [path.join(REPO_ROOT, "scripts", "build-userscript.mjs")], {
        dryRun: opts.dryRun,
      });
    }
  }

  if (process.platform === "linux") {
    await installLinux({ opts, port, execEnabled, execShell, stateDir, extraRelayModules });
  } else if (process.platform === "darwin") {
    await installMacOS({ opts, port, execEnabled, execShell, stateDir, extraRelayModules });
  } else if (process.platform === "win32") {
    await installWindows({ opts, port, execEnabled, execShell, stateDir, extraRelayModules });
  } else {
    throw new Error(
      `暂不支持自动安装服务的平台: ${process.platform}，请使用 pnpm start 前台运行。`,
    );
  }
}

const isMainModule =
  Boolean(process.argv[1]) &&
  pathKey(realpathOrResolved(process.argv[1])) === pathKey(realpathOrResolved(ENTRY_PATH));

if (isMainModule) {
  main().catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
}
