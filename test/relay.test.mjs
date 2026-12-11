import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createRelayServer } from "../src/relay/index.mjs";
import {
  clampInt,
  expandHomePath,
  findExecutableInPath,
  isInsideRoot,
  isWindowsNonSystemDrivePath,
  loadConfig,
  parseAllowedRoots,
  resolveDirInsideRoots,
  resolveStateDir,
  shortenHomePath,
} from "../src/relay/core/config.mjs";
import {
  buildPowerShellEncodedScript,
  buildShellInvocation,
  resolveExecShell,
} from "../src/relay/core/process.mjs";
import {
  createRepoRegistry,
  deriveArchiveStem,
  parseGitConfigCore,
  resolveGitRepoContext,
} from "../src/relay/core/repo-registry.mjs";
import {
  encodeUtf16LeWithBom,
  escapeSystemdValue,
  escapeXml,
  parseCliArgs,
  renderLaunchdPlist,
  renderSystemdUnit,
  renderWindowsSupervisorScript,
  renderWindowsTaskXml,
} from "../scripts/install.mjs";
import { decodeUtf8BufferSafe, resolveExecCwd } from "../src/relay/modules/exec/index.mjs";
import { buildHandoffSummary } from "../src/relay/modules/handoff/index.mjs";
import { packRepoArchive } from "../src/relay/modules/repo-pack/index.mjs";
import {
  applyPatchToRepo,
  expandWindowsEnvVars,
  hasMakeAllTarget,
  identifyPatchTarget,
  inspectPatchForRepo,
  parsePatchMetadata,
  parseWindowsRegQueryValue,
  resolveDefaultPatchScanDirs,
  resolveTerminalLaunch,
} from "../src/relay/modules/patch-apply/index.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RELAY_ENTRY = path.resolve(HERE, "..", "src", "relay", "index.mjs");

function makeTempDir(prefix = "gw-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return process.platform === "win32" ? fs.realpathSync.native(dir) : dir;
}

function runGitSync(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => {
      out += c.toString("utf8");
    });
    child.stderr.on("data", (c) => {
      err += c.toString("utf8");
    });
    child.on("close", (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`git ${args.join(" ")} failed (${code}): ${err}`));
    });
  });
}

function listZipEntries(buf) {
  const eocdSig = 0x06054b50;
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= 0; i -= 1) {
    if (buf.readUInt32LE(i) === eocdSig) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, "ZIP EOCD signature must exist");
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  let ptr = buf.readUInt32LE(eocdOffset + 16);
  const names = [];
  for (let i = 0; i < totalEntries; i += 1) {
    assert.equal(buf.readUInt32LE(ptr), 0x02014b50, "Central dir signature");
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    names.push(buf.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf8"));
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

function rawHttpRequest({ port, method = "GET", reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function startInProcessRelay(options = {}) {
  const stateDir = options.stateDir ?? makeTempDir("gw-state-");
  const ownsStateDir = !options.stateDir;
  const relay = await createRelayServer({
    port: 0,
    stateDir,
    logger: () => {},
    ...options,
    env: { ...process.env, ...options.env },
  });
  const info = await relay.start();
  return {
    ...relay,
    ...info,
    stateDir,
    stop: async () => {
      await relay.close();
      if (ownsStateDir) fs.rmSync(stateDir, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------------------
// Core config & path helpers
// ---------------------------------------------------------------------------

test("expandHomePath, isInsideRoot, clampInt, and decodeUtf8BufferSafe work as expected", () => {
  const home = os.homedir();
  assert.equal(expandHomePath("~", "/tmp"), home);
  assert.equal(expandHomePath("~/repo/alpha", "/tmp"), path.join(home, "repo", "alpha"));
  assert.equal(expandHomePath('"~/repo/my dir"', "/tmp"), path.join(home, "repo", "my dir"));
  assert.equal(expandHomePath("'~/repo/a'", "/tmp"), path.join(home, "repo", "a"));
  assert.equal(expandHomePath("sub/dir", "/base"), path.resolve("/base", "sub/dir"));

  assert.equal(isInsideRoot("/home/dev", "/home/dev"), true);
  assert.equal(isInsideRoot("/home/dev/repo", "/home/dev"), true);
  assert.equal(isInsideRoot("/home/dev/..cache", "/home/dev"), true);
  assert.equal(isInsideRoot("/home/dev-other", "/home/dev"), false);
  assert.equal(isInsideRoot("/etc", "/home/dev"), false);
  assert.deepEqual(parseAllowedRoots(":", "/home/dev", { platform: "linux", homeDir: "/home/dev" }), [
    path.posix.resolve("/home/dev"),
  ]);

  assert.equal(clampInt(null, 1, 20, 8), 8);
  assert.equal(clampInt(undefined, 1, 20, 8), 8);
  assert.equal(clampInt("", 1, 20, 8), 8);
  assert.equal(clampInt("0", 1, 20, 8), 1);
  assert.equal(clampInt("99", 1, 20, 8), 20);

  const text = "你好世界abc";
  const full = Buffer.from(text, "utf8");
  assert.equal(decodeUtf8BufferSafe(full.subarray(0, 7), true), "你好");
  assert.equal(decodeUtf8BufferSafe(full.subarray(0, 8), true), "你好");
  assert.equal(decodeUtf8BufferSafe(full.subarray(0, 6), true), "你好");
  assert.equal(decodeUtf8BufferSafe(full, false), text);
});

test("resolveExecCwd enforces allowedRoots and catches symlink escapes", () => {
  const root = makeTempDir("gw-root-");
  const inside = path.join(root, "alpha");
  const outside = makeTempDir("gw-out-");
  const escapeLink = path.join(root, "escape");
  fs.mkdirSync(inside);
  fs.symlinkSync(outside, escapeLink, process.platform === "win32" ? "junction" : "dir");

  try {
    const okRes = resolveExecCwd("alpha", { defaultCwd: root, allowedRoots: [root] });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.cwd, fs.realpathSync(inside));

    const missingRes = resolveExecCwd(path.join(root, "missing"), {
      defaultCwd: root,
      allowedRoots: [root],
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.status, 400);
    assert.equal(missingRes.error, "bad_cwd");

    const outsideRes = resolveExecCwd(outside, { defaultCwd: root, allowedRoots: [root] });
    assert.equal(outsideRes.ok, false);
    assert.equal(outsideRes.status, 403);
    assert.equal(outsideRes.error, "cwd_not_allowed");

    const symlinkRes = resolveExecCwd(escapeLink, { defaultCwd: root, allowedRoots: [root] });
    assert.equal(symlinkRes.ok, false);
    assert.equal(symlinkRes.status, 403);
    assert.equal(symlinkRes.error, "cwd_not_allowed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Core HTTP: Host check, Token auth, No CORS, /health, /api/hello, /api/diag, /api/replies
// ---------------------------------------------------------------------------

test("Core HTTP enforces loopback Host, X-Gemini-Watch-Token auth, no CORS, and aggregates /health", async () => {
  const tmpDir = makeTempDir("gw-core-");
  const fakeScript = path.join(tmpDir, "gemini-watch.user.js");
  fs.writeFileSync(fakeScript, "// ==UserScript==\n// @name gemini-watch\n// ==/UserScript==\n");

  const relay = await startInProcessRelay({
    userscriptPath: fakeScript,
    env: { EXEC_CWD: tmpDir, EXEC_ALLOWED_ROOTS: tmpDir },
  });

  try {
    // 1. Non-loopback Host header rejected with 403
    const badHost = await rawHttpRequest({
      port: relay.port,
      reqPath: "/health",
      headers: { Host: "evil.example.com:8710" },
    });
    assert.equal(badHost.status, 403);
    assert.equal(JSON.parse(badHost.text).error, "invalid_host");
    assert.equal(badHost.headers["access-control-allow-origin"], undefined);

    // 2. OPTIONS returns 204 with no CORS headers
    const optRes = await fetch(`${relay.baseUrl}/api/replies`, { method: "OPTIONS" });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get("access-control-allow-origin"), null);

    // 3. Token persisted at <stateDir>/token with 0600 permissions
    const tokenPath = path.join(relay.stateDir, "token");
    assert.equal(fs.existsSync(tokenPath), true);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(tokenPath).mode & 0o777, 0o600);
    }
    const tokenRes = await fetch(`${relay.baseUrl}/api/token`);
    assert.equal(tokenRes.status, 200);
    assert.equal(tokenRes.headers.get("access-control-allow-origin"), null);
    const { token } = await tokenRes.json();
    assert.match(token, /^[0-9a-f]{48}$/);

    // 4. Userscript served at /gemini-watch.user.js
    const scriptRes = await fetch(`${relay.baseUrl}/gemini-watch.user.js`);
    assert.equal(scriptRes.status, 200);
    assert.match(await scriptRes.text(), /@name gemini-watch/);

    // 5. /api/hello & /api/diag
    const helloRes = await fetch(`${relay.baseUrl}/api/hello`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://gemini.google.com/app", version: "1.0.0" }),
    });
    assert.equal(helloRes.status, 200);

    const diagUnauth = await fetch(`${relay.baseUrl}/api/diag`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: "probe" }),
    });
    assert.equal(diagUnauth.status, 401);

    const diagOk = await fetch(`${relay.baseUrl}/api/diag`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": token },
      body: JSON.stringify({
        event: "dom_ready",
        url: "https://gemini.google.com/app",
        detail: { ok: true },
      }),
    });
    assert.equal(diagOk.status, 200);
    const diagLines = fs
      .readFileSync(path.join(relay.stateDir, "diag.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(diagLines.length, 1);
    assert.equal(diagLines[0].event, "dom_ready");

    // 6. /health aggregates core + all 4 main modules
    const health = await (await fetch(`${relay.baseUrl}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.last_hello.version, "1.0.0");
    assert.equal(health.last_diag.event, "dom_ready");
    for (const coreMod of ["exec", "handoff", "repo-pack", "patch-apply"]) {
      assert.ok(health.modules.includes(coreMod), `health.modules missing ${coreMod}`);
    }
    assert.equal(health.exec.enabled, true);
    assert.equal(health.handoff.endpoint, "/api/handoff");
    assert.ok(Array.isArray(health.repo_pack.endpoints));
    assert.ok(Array.isArray(health.patch_apply.endpoints));
  } finally {
    await relay.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("POST /api/replies saves full >128KiB markdown without truncation and isolates failing onReplySaved hooks", async () => {
  const relay = await startInProcessRelay();
  const observedEvents = [];

  relay.ctx.onReplySaved("observer-a", async (event) => {
    observedEvents.push({
      id: event.record.conversation_id,
      meta: event.meta,
      bytes: event.record.utf8_bytes,
    });
    return { ok: true, tagged: event.meta.source ?? "none" };
  });

  relay.ctx.onReplySaved("flaky-downstream", async () => {
    throw new Error("downstream_boom");
  });

  relay.ctx.onReplySaved("observer-b", async () => ({ ok: true, afterError: true }));

  try {
    // Reject unauthorized
    const unauth = await fetch(`${relay.baseUrl}/api/replies`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: "c1", turnId: "t1", markdown: "hi" }),
    });
    assert.equal(unauth.status, 401);

    // Reject empty markdown
    const emptyRes = await fetch(`${relay.baseUrl}/api/replies`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
      body: JSON.stringify({ conversationId: "c1", turnId: "t1", markdown: "   " }),
    });
    assert.equal(emptyRes.status, 400);

    // Save >150 KiB markdown -> NO 128 KiB truncation, returns 200 despite flaky hook throwing
    const hugeMarkdown = `START-${"中".repeat(55000)}-END`;
    assert.ok(Buffer.byteLength(hugeMarkdown, "utf8") > 128 * 1024);

    const res = await fetch(`${relay.baseUrl}/api/replies`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
      body: JSON.stringify({
        conversationId: "conv-big",
        turnId: "turn-9",
        title: "长回复测试",
        url: "https://gemini.google.com/app/conv-big",
        model: "gemini-2.5-pro",
        markdown: hugeMarkdown,
        silent: false,
        pageVisible: true,
        hasFocus: false,
        meta: { source: "unit-test", priority: 1 },
      }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.utf8_bytes, Buffer.byteLength(hugeMarkdown, "utf8"));
    assert.deepEqual(body.hooks["observer-a"], { ok: true, tagged: "unit-test" });
    assert.equal(body.hooks["flaky-downstream"].ok, false);
    assert.match(body.hooks["flaky-downstream"].error, /downstream_boom/);
    assert.deepEqual(body.hooks["observer-b"], { ok: true, afterError: true });

    // Verify full untruncated markdown persisted in replies.jsonl
    const saved = fs
      .readFileSync(path.join(relay.stateDir, "replies.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(saved.length, 1);
    assert.equal(saved[0].markdown, hugeMarkdown);
    assert.equal(saved[0].page_visible, true);
    assert.equal(saved[0].has_focus, false);
    assert.equal(saved[0].page_focused, false);
    assert.equal(saved[0].model, "gemini-2.5-pro");
    assert.deepEqual(saved[0].meta, { source: "unit-test", priority: 1 });
    assert.equal(observedEvents.length, 1);
  } finally {
    await relay.stop();
  }
});

// ---------------------------------------------------------------------------
// Module: exec
// ---------------------------------------------------------------------------

test("POST /api/exec runs commands, enforces cwd boundary, handles timeout, truncation, and concurrency", async () => {
  const root = makeTempDir("gw-exec-root-");
  const sub = path.join(root, "alpha");
  const outside = makeTempDir("gw-exec-out-");
  fs.mkdirSync(sub);

  const relay = await startInProcessRelay({
    env: {
      EXEC_ENABLED: "1",
      EXEC_CWD: root,
      EXEC_ALLOWED_ROOTS: root,
      EXEC_TIMEOUT_MS: "5000",
      EXEC_MAX_OUTPUT_BYTES: "2048",
    },
  });

  try {
    const health = await (await fetch(`${relay.baseUrl}/health`)).json();
    assert.equal(health.exec.cwd, fs.realpathSync(root));
    assert.equal(health.exec.timeout_ms, 5000);
    assert.equal(health.exec.max_output_bytes, 2048);

    const nodeCmd =
      process.platform === "win32"
        ? `& '${process.execPath.replace(/'/g, "''")}'`
        : `'${process.execPath.replace(/'/g, "'\\''")}'`;

    // 1. Normal execution in allowed subdirectory
    const resOk = await fetch(`${relay.baseUrl}/api/exec`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
      body: JSON.stringify({
        command: `${nodeCmd} -e "process.stdout.write(process.cwd() + String.fromCharCode(10)); process.stderr.write('err' + String.fromCharCode(10));"`,
        cwd: "alpha",
        conversation_id: "conv-exec-1",
        turn_id: "turn-1",
        block_index: 0,
      }),
    });
    assert.equal(resOk.status, 200);
    const bodyOk = await resOk.json();
    assert.equal(bodyOk.ok, true);
    assert.equal(bodyOk.cwd, fs.realpathSync(sub));
    assert.equal(bodyOk.stdout.trim(), fs.realpathSync(sub));
    assert.equal(bodyOk.stderr.trim(), "err");

    // 2. Disallowed cwd rejected with 403
    const resForbidden = await fetch(`${relay.baseUrl}/api/exec`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
      body: JSON.stringify({ command: `${nodeCmd} -e "console.log(process.cwd())"`, cwd: outside }),
    });
    assert.equal(resForbidden.status, 403);
    assert.equal((await resForbidden.json()).error, "cwd_not_allowed");

    // 3. Output truncation respects EXEC_MAX_OUTPUT_BYTES
    const resTrunc = await fetch(`${relay.baseUrl}/api/exec`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
      body: JSON.stringify({
        command: `${nodeCmd} -e "process.stdout.write('x'.repeat(4096))"`,
        conversation_id: "conv-exec-1",
      }),
    });
    const bodyTrunc = await resTrunc.json();
    assert.equal(bodyTrunc.truncated, true);
    assert.equal(bodyTrunc.stdout_bytes, 2048);

    // 4. Timeout kills process group and marks timed_out: true
    const resTimeout = await fetch(`${relay.baseUrl}/api/exec`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
      body: JSON.stringify({
        command: `${nodeCmd} -e "setTimeout(() => {}, 10000)"`,
        timeout_ms: 1000,
        conversation_id: "conv-exec-timeout",
      }),
    });
    assert.equal(resTimeout.status, 200);
    const bodyTimeout = await resTimeout.json();
    assert.equal(bodyTimeout.timed_out, true);

    // 5. Concurrent exec returns 409 busy
    const [r1, r2] = await Promise.all([
      fetch(`${relay.baseUrl}/api/exec`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
        body: JSON.stringify({
          command: `${nodeCmd} -e "setTimeout(() => console.log('first'), 300)"`,
        }),
      }),
      fetch(`${relay.baseUrl}/api/exec`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
        body: JSON.stringify({ command: `${nodeCmd} -e "console.log('second')"` }),
      }),
    ]);
    assert.deepEqual([r1.status, r2.status].sort(), [200, 409]);

    // Verify exec.jsonl persisted records
    const lines = fs
      .readFileSync(path.join(relay.stateDir, "exec.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.ok(lines.length >= 4);
    assert.equal(lines[0].cwd, fs.realpathSync(sub));
  } finally {
    await relay.stop();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Module: handoff
// ---------------------------------------------------------------------------

test("buildHandoffSummary strips # run blocks, respects maxChars, and GET /api/handoff aggregates replies + exec", async () => {
  const unitSummary = buildHandoffSummary({
    conversationId: "conv-42",
    defaultCwd: "/tmp/alpha",
    allowedRoots: ["/tmp/alpha"],
    timeoutMs: 90000,
    maxChars: 8000,
    replyRecords: [
      {
        conversation_id: "conv-42",
        title: "排查构建失败",
        url: "https://gemini.google.com/app/conv-42",
        markdown: [
          "先看下日志。",
          "```bash",
          '# run timeout=60 cwd="/tmp/alpha"',
          "cat big.log",
          "```",
          "接下来检查配置。",
        ].join("\n"),
      },
    ],
    execRecords: [
      {
        conversation_id: "conv-42",
        cwd: "/tmp/alpha",
        command: "npm test",
        exit_code: 1,
        duration_ms: 42,
        stdout: `${"X".repeat(600)}\nTAIL_END`,
        stderr: "FAIL assertion",
      },
    ],
  });
  assert.equal(unitSummary.title, "排查构建失败");
  assert.match(unitSummary.prompt, /\[执行 # run 命令\]/);
  assert.doesNotMatch(unitSummary.prompt, /cat big\.log/);
  assert.match(unitSummary.prompt, /TAIL_END/);
  assert.match(unitSummary.prompt, /FAIL assertion/);

  const root = makeTempDir("gw-handoff-");
  const relay = await startInProcessRelay({
    env: { EXEC_ENABLED: "1", EXEC_CWD: root, EXEC_ALLOWED_ROOTS: root },
  });

  try {
    const unauth = await fetch(`${relay.baseUrl}/api/handoff?conversation_id=c1`);
    assert.equal(unauth.status, 401);

    const badId = await fetch(`${relay.baseUrl}/api/handoff`, {
      headers: { "X-Gemini-Watch-Token": relay.token },
    });
    assert.equal(badId.status, 400);

    await fetch(`${relay.baseUrl}/api/replies`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
      body: JSON.stringify({
        conversationId: "conv-handoff-1",
        turnId: "turn-1",
        title: "调试测试会话",
        url: "https://gemini.google.com/app/conv-handoff-1",
        markdown: "发现版本不一致问题，建议检查 package.json。",
        silent: true,
      }),
    });

    await fetch(`${relay.baseUrl}/api/exec`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
      body: JSON.stringify({
        command: "echo handoff-check-output",
        conversation_id: "conv-handoff-1",
        turn_id: "turn-1",
        block_index: 0,
      }),
    });

    const handoffRes = await fetch(`${relay.baseUrl}/api/handoff?conversation_id=conv-handoff-1`, {
      headers: { "X-Gemini-Watch-Token": relay.token },
    });
    assert.equal(handoffRes.status, 200);
    const data = await handoffRes.json();
    assert.equal(data.ok, true);
    assert.equal(data.title, "调试测试会话");
    assert.equal(data.exec_total, 1);
    assert.equal(data.reply_total, 1);
    assert.match(data.prompt, /handoff-check-output/);
    assert.match(data.prompt, /发现版本不一致问题/);
  } finally {
    await relay.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Module: repo-pack
// ---------------------------------------------------------------------------

test("packRepoArchive handles git, bare-git, and non-git dirs; HTTP /api/repos* manages custom paths, packs ZIP with X-Repo-Pack-Meta, and tracks recentPacks", async () => {
  assert.equal(deriveArchiveStem("/tmp/repo/alpha"), "alpha");
  assert.equal(deriveArchiveStem("/tmp/.local/share/yadm/repo.git"), "yadm");

  const root = makeTempDir("gw-repos-");
  const scanDir = path.join(root, "repo");
  const gitProj = path.join(scanDir, "alpha");
  const bareParent = path.join(root, "yadm");
  const bareRepo = path.join(bareParent, "repo.git");
  const plainDir = path.join(root, "beta-assets");
  const outside = makeTempDir("gw-repos-out-");
  fs.mkdirSync(gitProj, { recursive: true });
  fs.mkdirSync(bareParent, { recursive: true });
  fs.mkdirSync(plainDir, { recursive: true });

  await runGitSync(["init"], gitProj);
  await runGitSync(["config", "user.email", "test@example.com"], gitProj);
  await runGitSync(["config", "user.name", "Test"], gitProj);
  fs.writeFileSync(path.join(gitProj, ".gitignore"), "ignored.log\nnode_modules/\n");
  fs.writeFileSync(path.join(gitProj, "tracked.txt"), "hello tracked\n".repeat(40));
  fs.writeFileSync(path.join(gitProj, "untracked.txt"), "hello untracked\n");
  fs.writeFileSync(path.join(gitProj, "ignored.log"), "secret log\n");
  fs.mkdirSync(path.join(gitProj, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(gitProj, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
  await runGitSync(["add", ".gitignore", "tracked.txt"], gitProj);
  await runGitSync(["commit", "-m", "init"], gitProj);
  await runGitSync(["clone", "--bare", gitProj, bareRepo], root);

  fs.writeFileSync(path.join(plainDir, ".gitignore"), "*.tmp\n");
  fs.writeFileSync(path.join(plainDir, "main.txt"), "asset\n");
  fs.writeFileSync(path.join(plainDir, "scratch.tmp"), "ignore\n");

  const relay = await startInProcessRelay({
    env: {
      EXEC_CWD: root,
      EXEC_ALLOWED_ROOTS: root,
      PACK_ALLOWED_ROOTS: root,
      PACK_SCAN_ROOTS: scanDir,
    },
  });

  try {
    // Direct unit checks for git, bare-git, non-git
    const gitPacked = await packRepoArchive(gitProj);
    assert.equal(gitPacked.ok, true);
    assert.equal(gitPacked.mode, "git");
    assert.ok(gitPacked.zip_bytes < gitPacked.raw_bytes);
    const gitNames = listZipEntries(gitPacked.buffer);
    assert.ok(gitNames.includes("alpha/tracked.txt"));
    assert.ok(gitNames.includes("alpha/untracked.txt"));
    assert.ok(
      !gitNames.some(
        (n) => n.includes(".git/") || n.includes("ignored.log") || n.includes("node_modules"),
      ),
    );

    const barePacked = await packRepoArchive(bareRepo);
    assert.equal(barePacked.ok, true);
    assert.equal(barePacked.mode, "git-bare");
    assert.equal(barePacked.filename, "yadm.zip");
    assert.ok(listZipEntries(barePacked.buffer).includes("yadm/tracked.txt"));

    const dirPacked = await packRepoArchive(plainDir);
    assert.equal(dirPacked.ok, true);
    assert.equal(dirPacked.mode, "dir");
    const dirNames = listZipEntries(dirPacked.buffer);
    assert.ok(dirNames.includes("beta-assets/main.txt"));
    assert.ok(!dirNames.some((n) => n.includes("scratch.tmp")));

    // HTTP /api/repos
    const listRes = await fetch(`${relay.baseUrl}/api/repos`, {
      headers: { "X-Gemini-Watch-Token": relay.token },
    });
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    assert.equal(listData.ok, true);
    assert.ok(listData.items.some((i) => i.name === "alpha" && i.exists === true));
    assert.ok(listData.items.every((i) => !i.preset || i.exists));

    // Add custom path
    const addRes = await fetch(`${relay.baseUrl}/api/repos/custom`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
      body: JSON.stringify({ path: plainDir }),
    });
    assert.equal(addRes.status, 200);
    assert.equal((await addRes.json()).item.custom, true);

    // Reject pack outside allowed roots
    const forbiddenRes = await fetch(`${relay.baseUrl}/api/repos/pack`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
      body: JSON.stringify({ path: outside }),
    });
    assert.equal(forbiddenRes.status, 403);

    // Pack repo -> ZIP + X-Repo-Pack-Meta + recentPacks updated
    const packRes = await fetch(`${relay.baseUrl}/api/repos/pack`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
      body: JSON.stringify({ path: plainDir }),
    });
    assert.equal(packRes.status, 200);
    assert.equal(packRes.headers.get("content-type"), "application/zip");
    const meta = JSON.parse(packRes.headers.get("x-repo-pack-meta"));
    assert.equal(meta.filename, "beta-assets.zip");
    assert.equal(meta.mode, "dir");
    assert.equal(meta.files, 2); // .gitignore + main.txt
    const zipEntries = listZipEntries(Buffer.from(await packRes.arrayBuffer()));
    assert.ok(zipEntries.includes("beta-assets/main.txt"));

    // Verify recentPacks now places beta-assets in recent group
    const afterPackList = await (
      await fetch(`${relay.baseUrl}/api/repos`, {
        headers: { "X-Gemini-Watch-Token": relay.token },
      })
    ).json();
    assert.equal(afterPackList.groups[0].id, "recent");
    assert.equal(afterPackList.groups[0].items[0].name, "beta-assets");

    // DELETE /api/repos/custom
    const delRes = await fetch(`${relay.baseUrl}/api/repos/custom`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
      body: JSON.stringify({ path: plainDir }),
    });
    assert.equal(delRes.status, 200);
    assert.equal((await delRes.json()).custom_paths.length, 0);

    // Registry recentPacks top-10 ordering check
    const regCfg = path.join(root, "recent-order.json");
    const regScan = path.join(root, "reg-scan");
    fs.mkdirSync(regScan, { recursive: true });
    const recentEntries = [];
    for (let i = 1; i <= 12; i += 1) {
      const p = path.join(regScan, `proj-${String(i).padStart(2, "0")}`);
      fs.mkdirSync(p, { recursive: true });
      recentEntries.push({
        stem: path.basename(p),
        path: p,
        packed_at: `2026-05-01T${String(i).padStart(2, "0")}:00:00.000Z`,
      });
    }
    fs.writeFileSync(regCfg, JSON.stringify({ custom_paths: [], recent_packs: recentEntries }));
    const reg = createRepoRegistry({
      configPath: regCfg,
      defaultCwd: root,
      allowedRoots: [root],
      scanRoots: [regScan],
      presets: [],
    });
    const listed = reg.listAvailableRepos();
    assert.equal(listed.groups[0].id, "recent");
    assert.equal(listed.groups[0].items.length, 10);
    assert.equal(listed.groups[0].items[0].name, "proj-12");
    assert.equal(listed.groups[0].items[9].name, "proj-03");
  } finally {
    await relay.stop();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Module: patch-apply
// ---------------------------------------------------------------------------

test("parsePatchMetadata, identifyPatchTarget, hasMakeAllTarget, and resolveTerminalLaunch cover all matching & safety cases", () => {
  const work = makeTempDir("gw-patch-unit-");
  const repoA = path.join(work, "alpha");
  const repoB = path.join(work, "alpha-e2e");
  const repoC = path.join(work, "beta");
  for (const d of [repoA, repoB, repoC]) {
    fs.mkdirSync(path.join(d, ".git"), { recursive: true });
  }
  fs.writeFileSync(path.join(repoA, "service.go"), "package main\n");
  fs.writeFileSync(path.join(repoB, "e2e.go"), "package e2e\n");
  fs.writeFileSync(path.join(repoC, "index.mjs"), "console.log(1);\n");

  const candidates = [repoA, repoB, repoC].map((d) => ({
    name: path.basename(d),
    path: d,
    resolved: fs.realpathSync(d),
    exists: true,
    is_git: true,
    is_bare_git: false,
  }));

  try {
    const sampleDiff = [
      "diff --git a/e2e.go b/e2e.go",
      "--- a/e2e.go",
      "+++ b/e2e.go",
      "@@ -1 +1 @@",
      "-package e2e",
      "+package e2e_v2",
      "",
    ].join("\n");

    // Longest prefix match (alpha-e2e vs alpha)
    const m1 = identifyPatchTarget({
      filename: "alpha-e2e--fix-timeout (1).patch",
      content: sampleDiff,
      candidates,
    });
    assert.equal(m1.status, "matched");
    assert.equal(m1.match_reason, "filename_prefix");
    assert.equal(m1.repo.name, "alpha-e2e");

    // Explicit header match
    const m2 = identifyPatchTarget({
      filename: "changes.patch",
      content: `# repo: beta\ndiff --git a/index.mjs b/index.mjs\n--- a/index.mjs\n+++ b/index.mjs\n@@ -1 +1 @@\n-console.log(1);\n+console.log(2);\n`,
      candidates,
    });
    assert.equal(m2.status, "matched");
    assert.equal(m2.match_reason, "header");
    assert.equal(m2.repo.name, "beta");

    // Diff outer prefix selects -p2
    const m3 = identifyPatchTarget({
      filename: "output.patch",
      content:
        "diff --git a/beta/index.mjs b/beta/index.mjs\n--- a/beta/index.mjs\n+++ b/beta/index.mjs\n@@ -1 +1 @@\n-console.log(1);\n+console.log(3);\n",
      candidates,
    });
    assert.equal(m3.status, "matched");
    assert.equal(m3.match_reason, "diff_prefix");
    assert.equal(m3.strip_level, 2);

    // File overlap fallback
    const m4 = identifyPatchTarget({ filename: "fix.patch", content: sampleDiff, candidates });
    assert.equal(m4.status, "matched");
    assert.equal(m4.match_reason, "file_overlap");
    assert.equal(m4.repo.name, "alpha-e2e");

    // Unsafe path traversal blocked
    const m5 = identifyPatchTarget({
      filename: "beta.patch",
      content:
        "diff --git a/../escape.txt b/../escape.txt\n--- a/../escape.txt\n+++ b/../escape.txt\n@@ -1 +1 @@\n-a\n+b\n",
      candidates,
    });
    assert.equal(m5.status, "unsafe_patch");
    assert.equal(m5.error, "unsafe_patch_path");

    const parsedMeta = parsePatchMetadata(sampleDiff, "e2e.patch");
    assert.equal(parsedMeta.valid, true);
    assert.equal(parsedMeta.additions, 1);
    assert.equal(parsedMeta.deletions, 1);
    assert.equal(parsedMeta.hunks, 1);

    // Makefile `all` target detection (direct, variable include, wildcard include, negative)
    const noAll = path.join(work, "mk-no-all");
    fs.mkdirSync(noAll);
    fs.writeFileSync(path.join(noAll, "Makefile"), ".PHONY: all\nall := 1\nmyall:\n\techo no\n");
    assert.equal(hasMakeAllTarget(noAll), false);

    const wildAll = path.join(work, "mk-wild-all");
    fs.mkdirSync(path.join(wildAll, "mk"), { recursive: true });
    fs.writeFileSync(
      path.join(wildAll, "Makefile"),
      "MK_DIR := mk\ninclude $(wildcard $(MK_DIR)/*.mk)\n",
    );
    fs.writeFileSync(path.join(wildAll, "mk", "10-all.mk"), "all:\n\techo ok\n");
    assert.equal(hasMakeAllTarget(wildAll), true);

    // Terminal launch resolution
    const fakeWhich = (avail) => (cmd) => avail[cmd] ?? null;
    assert.deepEqual(
      resolveTerminalLaunch("/tmp/alpha", {
        platform: "linux",
        env: { OPEN_TERMINAL_CMD: "kitty" },
        which: fakeWhich({ kitty: "/usr/bin/kitty" }),
      }),
      { terminal: "kitty", command: "/usr/bin/kitty", args: ["--directory", "/tmp/alpha"] },
    );
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("HTTP /api/patches/* covers downloads, inspect, apply, conflict block, history re-apply block, delete, make-all, and open-terminal", async () => {
  const root = makeTempDir("gw-patch-http-");
  const scanDir = path.join(root, "repo");
  const downloadsDir = path.join(root, "Downloads");
  const repoA = path.join(scanDir, "alpha");
  const repoB = path.join(scanDir, "beta");
  const markerFile = path.join(root, "term-cwd.txt");
  const fakeTerm = path.join(root, process.platform === "win32" ? "fake-term.cmd" : "fake-term.sh");

  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  fs.mkdirSync(downloadsDir, { recursive: true });
  if (process.platform === "win32") {
    fs.writeFileSync(fakeTerm, `@echo off\r\ncd > "${markerFile}"\r\n`);
  } else {
    fs.writeFileSync(fakeTerm, `#!/bin/sh\npwd > "${markerFile}"\n`, { mode: 0o755 });
  }

  const initGit = (dir) => {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "t@t.local"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
    execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: dir });
  };
  initGit(repoA);
  fs.writeFileSync(path.join(repoA, "app.txt"), "line1\nline2\nline3\n");
  fs.writeFileSync(path.join(repoA, "Makefile"), ".PHONY: all\nall:\n\t@echo MAKE_ALL_OK\n");
  execFileSync("git", ["add", "-A"], { cwd: repoA });
  execFileSync("git", ["commit", "-q", "-m", "init A"], { cwd: repoA });

  initGit(repoB);
  fs.writeFileSync(path.join(repoB, "lib.txt"), "hello\nworld\n");
  execFileSync("git", ["add", "-A"], { cwd: repoB });
  execFileSync("git", ["commit", "-q", "-m", "init B"], { cwd: repoB });

  const patchA = [
    "# repo: alpha",
    "diff --git a/app.txt b/app.txt",
    "--- a/app.txt",
    "+++ b/app.txt",
    "@@ -1,3 +1,3 @@",
    " line1",
    "-line2",
    "+line2-updated",
    " line3",
    "",
  ].join("\n");
  const conflictPatchB = [
    "diff --git a/lib.txt b/lib.txt",
    "--- a/lib.txt",
    "+++ b/lib.txt",
    "@@ -1,2 +1,2 @@",
    " different",
    "-stale",
    "+new",
    "",
  ].join("\n");

  const patchAPath = path.join(downloadsDir, "alpha--feature.patch");
  const patchBPath = path.join(downloadsDir, "beta.patch");
  const nonPatchPath = path.join(downloadsDir, "notes.txt");
  fs.writeFileSync(patchAPath, patchA);
  fs.writeFileSync(patchBPath, conflictPatchB);
  fs.writeFileSync(nonPatchPath, "keep me");

  const relay = await startInProcessRelay({
    env: {
      EXEC_CWD: root,
      EXEC_ALLOWED_ROOTS: root,
      PACK_ALLOWED_ROOTS: root,
      PACK_SCAN_ROOTS: scanDir,
      PATCH_SCAN_DIRS: downloadsDir,
      OPEN_TERMINAL_CMD: fakeTerm,
    },
  });

  try {
    // 1. GET /api/patches/downloads
    const dlData = await (
      await fetch(`${relay.baseUrl}/api/patches/downloads`, {
        headers: { "X-Gemini-Watch-Token": relay.token },
      })
    ).json();
    assert.equal(dlData.ok, true);
    const itemA = dlData.patches.find((p) => p.filename === "alpha--feature.patch");
    const itemB = dlData.patches.find((p) => p.filename === "beta.patch");
    assert.equal(itemA.check.status, "clean");
    assert.equal(itemA.repo.has_make_all, true);
    assert.equal(itemB.check.status, "conflict");
    assert.equal(itemB.repo.has_make_all, false);

    // 2. POST /api/patches/inspect
    const inspectData = await (
      await fetch(`${relay.baseUrl}/api/patches/inspect`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
        body: JSON.stringify({ patches: [{ filename: "alpha.patch", content: patchA }] }),
      })
    ).json();
    assert.equal(inspectData.ok, true);
    assert.equal(inspectData.results[0].check.can_apply, true);

    // 3. Conflict blocked with 409
    const blockRes = await fetch(`${relay.baseUrl}/api/patches/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
      body: JSON.stringify({ patches: [{ file_path: itemB.file_path }] }),
    });
    assert.equal(blockRes.status, 409);
    assert.equal((await blockRes.json()).results[0].error, "patch_conflict");

    // 4. Clean apply succeeds and logs to patch-applied.jsonl
    const applyRes = await fetch(`${relay.baseUrl}/api/patches/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
      body: JSON.stringify({ patches: [{ file_path: itemA.file_path }] }),
    });
    assert.equal(applyRes.status, 200);
    assert.equal(
      fs.readFileSync(path.join(repoA, "app.txt"), "utf8"),
      "line1\nline2-updated\nline3\n",
    );

    // 5. Subsequent edit -> history detects already_applied (not conflict!)
    fs.writeFileSync(path.join(repoA, "app.txt"), "changed1\nchanged2\nchanged3\n");
    const reApplyRes = await fetch(`${relay.baseUrl}/api/patches/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
      body: JSON.stringify({ patches: [{ file_path: itemA.file_path }] }),
    });
    assert.equal(reApplyRes.status, 409);
    const reApplyData = await reApplyRes.json();
    assert.equal(reApplyData.results[0].error, "already_applied");
    assert.equal(reApplyData.results[0].check.applied_source, "history");

    // 6. POST /api/patches/make-all succeeds on alpha (when make is installed), rejects beta
    if (findExecutableInPath("make")) {
      const makeOk = await (
        await fetch(`${relay.baseUrl}/api/patches/make-all`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
          body: JSON.stringify({ repo_path: repoA }),
        })
      ).json();
      assert.equal(makeOk.ok, true);
      assert.equal(makeOk.passed, true);
      assert.match(makeOk.stdout, /MAKE_ALL_OK/);
    }

    const makeNoRes = await fetch(`${relay.baseUrl}/api/patches/make-all`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
      body: JSON.stringify({ repo_path: repoB }),
    });
    assert.equal(makeNoRes.status, 400);
    assert.equal((await makeNoRes.json()).error, "no_make_all");

    // 7. POST /api/patches/open-terminal launches fakeTerm in repoB
    const termRes = await fetch(`${relay.baseUrl}/api/patches/open-terminal`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
      body: JSON.stringify({ repo_path: repoB }),
    });
    assert.equal(termRes.status, 200);
    let recordedCwd = "";
    for (let i = 0; i < 30; i += 1) {
      if (fs.existsSync(markerFile)) {
        recordedCwd = fs.readFileSync(markerFile, "utf8").trim();
        if (recordedCwd) break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(fs.realpathSync(recordedCwd), fs.realpathSync(repoB));

    // 8. POST /api/patches/delete removes patch files, blocks non-patch
    const delOk = await fetch(`${relay.baseUrl}/api/patches/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
      body: JSON.stringify({ file_paths: [patchAPath] }),
    });
    assert.equal(delOk.status, 200);
    assert.equal(fs.existsSync(patchAPath), false);

    const delDeny = await fetch(`${relay.baseUrl}/api/patches/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
      body: JSON.stringify({ file_paths: [nonPatchPath] }),
    });
    assert.equal(delDeny.status, 403);
    assert.equal(fs.existsSync(nonPatchPath), true);

    // Direct -p2 reverse detection check
    const p2Root = makeTempDir("gw-p2-");
    const p2Repo = path.join(p2Root, "gamma");
    fs.mkdirSync(p2Repo);
    try {
      initGit(p2Repo);
      fs.writeFileSync(path.join(p2Repo, "f.txt"), "a\nb\n");
      execFileSync("git", ["add", "-A"], { cwd: p2Repo });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: p2Repo });
      const p2Patch =
        "diff --git a/gamma/f.txt b/gamma/f.txt\n--- a/gamma/f.txt\n+++ b/gamma/f.txt\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n";
      const clean = await inspectPatchForRepo({ repoDir: p2Repo, content: p2Patch });
      assert.equal(clean.ok, true);
      assert.equal(clean.strip_level, 2);
      const applied = await applyPatchToRepo({
        repoDir: p2Repo,
        content: p2Patch,
        precheck: clean,
      });
      assert.equal(applied.ok, true);
      const again = await inspectPatchForRepo({ repoDir: p2Repo, content: p2Patch });
      assert.equal(again.status, "already_applied");
      assert.equal(again.strip_level, 2);
    } finally {
      fs.rmSync(p2Root, { recursive: true, force: true });
    }
  } finally {
    await relay.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Directory auto-discovery: zero-coupling custom module extension point
// ---------------------------------------------------------------------------

test("createRelayServer({ modulesDir }) auto-discovers custom modules with async register, services, presets, regex routes, health, and onReplySaved", async () => {
  const tmpDir = makeTempDir("gw-custom-mods-");
  const modADir = path.join(tmpDir, "z-consumer");
  const modBDir = path.join(tmpDir, "a-provider");
  const extraRepo = path.join(tmpDir, "delta-repo");
  fs.mkdirSync(modADir, { recursive: true });
  fs.mkdirSync(modBDir, { recursive: true });
  fs.mkdirSync(extraRepo, { recursive: true });

  // Provider module (order: 5 -> loads before consumer order: 20)
  fs.writeFileSync(
    path.join(modBDir, "index.mjs"),
    `export default {
      name: "provider-mod",
      order: 5,
      async register(ctx) {
        await Promise.resolve();
        ctx.registerService("greeter", { greet: (who) => "hello:" + who });
        ctx.repos.registerPreset({ group: "other", name: "delta-repo", path: ${JSON.stringify(extraRepo)} });
        ctx.registerHealth("provider", () => ({ ready: true }));
        ctx.onReplySaved(async (event) => ({ ok: true, len: event.record.markdown.length }));
      },
    };\n`,
  );

  // Consumer module (order: 20, regex route + throwing reply hook)
  fs.writeFileSync(
    path.join(modADir, "index.mjs"),
    `export default {
      name: "consumer-mod",
      order: 20,
      register(ctx) {
        ctx.addRoute("GET", /^\\/api\\/greet\\/([a-z0-9-]+)$/, (req, res, { match }) => {
          const svc = ctx.getService("greeter");
          ctx.http.sendJSON(res, 200, { ok: true, message: svc.greet(match[1]) });
        });
        ctx.onReplySaved(async () => {
          throw new Error("consumer_hook_error");
        });
      },
    };\n`,
  );

  const relay = await startInProcessRelay({ modulesDir: tmpDir });
  try {
    assert.deepEqual(relay.modules, ["provider-mod", "consumer-mod"]);

    // Verify dynamic health namespace
    const health = await (await fetch(`${relay.baseUrl}/health`)).json();
    assert.deepEqual(health.provider, { ready: true });
    assert.deepEqual(health.modules, ["provider-mod", "consumer-mod"]);

    // Verify dynamic preset registered via ctx.repos.registerPreset
    const presets = relay.ctx.repos.getPresets();
    assert.ok(presets.some((p) => p.name === "delta-repo"));

    // Verify regex route + service collaboration
    const greetRes = await fetch(`${relay.baseUrl}/api/greet/world`, {
      headers: { "X-Gemini-Watch-Token": relay.token },
    });
    assert.equal(greetRes.status, 200);
    assert.deepEqual(await greetRes.json(), { ok: true, message: "hello:world" });

    // Verify onReplySaved hooks executed in order and error isolated
    const replyRes = await fetch(`${relay.baseUrl}/api/replies`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
      body: JSON.stringify({ conversationId: "c-mod", turnId: "t-mod", markdown: "hello!" }),
    });
    assert.equal(replyRes.status, 200);
    const replyBody = await replyRes.json();
    assert.deepEqual(replyBody.hooks["provider-mod"], { ok: true, len: 6 });
    assert.equal(replyBody.hooks["consumer-mod"].ok, false);
    assert.match(replyBody.hooks["consumer-mod"].error, /consumer_hook_error/);
  } finally {
    await relay.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Direct CLI execution & graceful SIGTERM
// ---------------------------------------------------------------------------

test("Direct execution of src/relay/index.mjs boots with GEMINI_WATCH_STATE_DIR and shuts down gracefully on SIGTERM", async () => {
  const stateDir = makeTempDir("gw-cli-state-");
  const port = 18710 + Math.floor(Math.random() * 10000);
  const child = spawn(process.execPath, [RELAY_ENTRY], {
    env: {
      ...process.env,
      PORT: String(port),
      GEMINI_WATCH_STATE_DIR: stateDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("relay cli start timeout")), 5000);
      let buf = "";
      child.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (buf.includes("relay_started")) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`relay exited early (${code}): ${buf}`));
      });
    });

    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.state_dir, stateDir);

    child.kill("SIGTERM");
    const exitCode = await new Promise((resolve) => child.once("exit", resolve));
    if (process.platform !== "win32") {
      assert.equal(exitCode, 0);
    }
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("Cross-platform config helpers: Windows paths, stateDir per OS, and findExecutableInPath", () => {
  assert.equal(
    expandHomePath("~\\repo\\demo", "C:\\Users\\Alice", {
      platform: "win32",
      homeDir: "C:\\Users\\Alice",
    }),
    "C:\\Users\\Alice\\repo\\demo",
  );
  assert.equal(
    isInsideRoot("c:\\Users\\Alice\\Repo\\sub", "C:\\Users\\Alice\\Repo", { platform: "win32" }),
    true,
  );
  assert.equal(
    isInsideRoot("\\\\?\\C:\\Users\\Alice\\Repo\\sub", "C:\\Users\\Alice\\Repo", {
      platform: "win32",
    }),
    true,
  );
  assert.equal(
    isInsideRoot("D:\\Other\\Repo", "C:\\Users\\Alice\\Repo", { platform: "win32" }),
    false,
  );
  assert.deepEqual(
    parseAllowedRoots("C:\\work\\a;D:\\work\\b,c:\\work\\a", "C:\\Users\\Alice", {
      platform: "win32",
      homeDir: "C:\\Users\\Alice",
    }),
    ["C:\\work\\a", "D:\\work\\b"],
  );
  assert.equal(
    shortenHomePath("c:\\users\\alice\\repo\\demo", {
      platform: "win32",
      homeDir: "C:\\Users\\Alice",
    }),
    "~/repo/demo",
  );
  assert.equal(shortenHomePath("C:\\sub", { platform: "win32", homeDir: "C:\\" }), "~/sub");

  assert.equal(
    resolveStateDir(
      {
        LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
        XDG_STATE_HOME: "/c/Users/Alice/.local/state",
      },
      null,
      { platform: "win32", homeDir: "C:\\Users\\Alice" },
    ),
    "C:\\Users\\Alice\\AppData\\Local\\gemini-watch",
  );
  assert.equal(
    resolveStateDir({}, null, {
      platform: "darwin",
      homeDir: "/Users/alice",
      existsSync: () => false,
    }),
    "/Users/alice/Library/Application Support/gemini-watch",
  );
  assert.equal(
    resolveStateDir({}, null, {
      platform: "darwin",
      homeDir: "/Users/alice",
      existsSync: (p) => p === "/Users/alice/.local/state/gemini-watch",
    }),
    "/Users/alice/.local/state/gemini-watch",
  );
  assert.equal(
    resolveStateDir({}, null, { platform: "linux", homeDir: "/home/alice" }),
    "/home/alice/.local/state/gemini-watch",
  );

  const fakeStat = (p) => {
    if (p === "C:\\Program Files\\Tool\\pwsh") return { isFile: () => true };
    if (p === "C:\\Program Files\\Tool\\pwsh.exe") return { isFile: () => true };
    if (p === "C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe") {
      const err = new Error("EINVAL");
      err.code = "EINVAL";
      throw err;
    }
    const err = new Error("ENOENT");
    err.code = "ENOENT";
    throw err;
  };
  const fakeLstat = (p) => {
    if (p === "C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe") {
      return { isDirectory: () => false };
    }
    const err = new Error("ENOENT");
    err.code = "ENOENT";
    throw err;
  };
  const winEnv = {
    Path: '"C:\\Program Files\\Tool";C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps',
    PATHEXT: ".EXE;.CMD",
  };
  assert.equal(
    findExecutableInPath("pwsh", {
      env: winEnv,
      platform: "win32",
      statSync: fakeStat,
      lstatSync: fakeLstat,
    }),
    "C:\\Program Files\\Tool\\pwsh.exe",
  );
  assert.equal(
    findExecutableInPath("wt.exe", {
      env: winEnv,
      platform: "win32",
      statSync: fakeStat,
      lstatSync: fakeLstat,
    }),
    "C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe",
  );
});

test("Cross-platform shell resolution, PowerShell EncodedCommand invocation, and terminal launch", () => {
  const winPwsh = resolveExecShell({
    platform: "win32",
    env: {},
    which: (cmd) => (cmd === "pwsh" ? "C:\\Program Files\\PowerShell\\7\\pwsh.exe" : null),
  });
  assert.equal(winPwsh.kind, "powershell");
  assert.equal(winPwsh.label, "pwsh");

  const winFallback = resolveExecShell({
    platform: "win32",
    env: {},
    which: (cmd) =>
      cmd === "powershell.exe"
        ? "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
        : null,
  });
  assert.equal(winFallback.kind, "powershell");
  assert.equal(winFallback.label, "powershell.exe");

  const winGitBash = resolveExecShell({
    platform: "win32",
    env: { EXEC_SHELL: "C:\\Program Files\\Git\\bin\\bash.exe" },
    which: (cmd) => cmd,
  });
  assert.equal(winGitBash.kind, "posix");

  const macZsh = resolveExecShell({
    platform: "darwin",
    env: { SHELL: "/bin/zsh" },
    existsSync: (p) => p === "/bin/zsh",
  });
  assert.equal(macZsh.command, "/bin/zsh");
  assert.equal(macZsh.label, "/bin/zsh -lc");

  const inv = buildShellInvocation({
    command: 'Write-Output "hello"',
    cwd: "C:\\Users\\Alice\\my 'repo'",
    env: { Path: "C:\\Windows\\System32" },
    platform: "win32",
    which: (cmd) => (cmd === "pwsh" ? "C:\\pwsh.exe" : null),
  });
  assert.equal(inv.args[3], "-EncodedCommand");
  assert.equal(inv.options.env.__GW_CWD, "C:\\Users\\Alice\\my 'repo'");
  assert.equal(inv.options.windowsHide, true);
  const decoded = Buffer.from(inv.args[4], "base64").toString("utf16le");
  assert.match(decoded, /Set-Location -LiteralPath \$__gwCwd -ErrorAction Stop/);
  assert.match(decoded, /Remove-Item Env:__GW_CWD/);
  assert.match(decoded, /Write-Output "hello"/);

  const ps = buildPowerShellEncodedScript("Get-Location");
  assert.equal(Buffer.from(ps.encoded, "base64").toString("utf16le"), ps.script);

  const cmdTerm = resolveTerminalLaunch("C:\\Users\\Alice\\a & calc", {
    platform: "win32",
    env: {},
    which: () => null,
  });
  assert.deepEqual(cmdTerm, {
    terminal: "cmd.exe",
    command: "cmd.exe",
    args: ["/c", "start", "", "cmd.exe"],
    windowsHide: true,
  });
});

test("createRepoRegistry filters non-existent presets while keeping missing custom paths", () => {
  const work = makeTempDir("gw-presets-");
  const existingRepo = path.join(work, "real-repo");
  const missingCustom = path.join(work, "missing-custom");
  const cfgPath = path.join(work, "repo-packs.json");
  fs.mkdirSync(existingRepo, { recursive: true });
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({ custom_paths: [{ path: missingCustom, added_at: new Date().toISOString() }] }),
  );
  try {
    const registry = createRepoRegistry({
      configPath: cfgPath,
      defaultCwd: work,
      allowedRoots: [work],
      scanRoots: [],
      presets: [
        { group: "repo", name: "real-repo", path: existingRepo },
        { group: "repo", name: "ghost-preset", path: path.join(work, "does-not-exist") },
      ],
    });
    const listing = registry.listAvailableRepos();
    assert.ok(listing.items.some((i) => i.name === "real-repo" && i.preset === true));
    assert.ok(!listing.items.some((i) => i.name === "ghost-preset"));
    assert.ok(
      listing.items.some((i) => i.name === "missing-custom" && i.custom === true && !i.exists),
    );
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("inspectPatchForRepo and applyPatchToRepo handle CRLF working trees with LF patches", async () => {
  const work = makeTempDir("gw-crlf-");
  try {
    execFileSync("git", ["init", "-q"], { cwd: work });
    execFileSync("git", ["config", "user.email", "t@t.local"], { cwd: work });
    execFileSync("git", ["config", "user.name", "t"], { cwd: work });
    execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: work });
    fs.writeFileSync(path.join(work, "hello.txt"), "one\r\ntwo\r\nthree\r\n");
    execFileSync("git", ["add", "-A"], { cwd: work });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: work });

    const lfPatch = [
      "diff --git a/hello.txt b/hello.txt",
      "--- a/hello.txt",
      "+++ b/hello.txt",
      "@@ -1,3 +1,3 @@",
      " one",
      "-two",
      "+TWO",
      " three",
      "",
    ].join("\n");

    const check = await inspectPatchForRepo({ repoDir: work, content: lfPatch });
    assert.equal(check.ok, true);
    assert.equal(check.can_apply, true);
    assert.equal(check.line_ending_mode, "crlf");
    assert.equal("effective_content" in check, false);

    const applied = await applyPatchToRepo({ repoDir: work, content: lfPatch, precheck: check });
    assert.equal(applied.ok, true);
    assert.equal(fs.readFileSync(path.join(work, "hello.txt"), "utf8"), "one\r\nTWO\r\nthree\r\n");

    const recheck = await inspectPatchForRepo({ repoDir: work, content: lfPatch });
    assert.equal(recheck.ok, false);
    assert.equal(recheck.status, "already_applied");
    assert.equal(recheck.applied_source, "reverse");
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("scripts/install.mjs renders valid Linux systemd, macOS launchd, and Windows Task Scheduler configs", () => {
  assert.deepEqual(parseCliArgs(["--dry-run", "--migrate", "--no-build"]), {
    dryRun: true,
    uninstall: false,
    migrate: true,
    noBuild: true,
    autostart: null,
    help: false,
  });
  assert.equal(parseCliArgs(["--autostart"]).autostart, true);
  assert.equal(parseCliArgs(["--no-autostart"]).autostart, false);
  assert.equal(escapeSystemdValue('/opt/my "node"/100%'), '"/opt/my \\"node\\"/100%%"');
  assert.equal(escapeXml("a & b <c> \"d\" 'e'"), "a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos;");

  const unit = renderSystemdUnit({
    nodePath: "/home/dev/.nvm/versions/node/v20/bin/node",
    repoRoot: "/home/dev/my repo/gemini-watch",
    port: 8710,
    execEnabled: "1",
    execShell: "/bin/zsh",
    stateDir: "/home/dev/.state/gw",
    envPath: "/usr/bin:/bin",
  });
  assert.match(unit, /WorkingDirectory=\/home\/dev\/my repo\/gemini-watch\n/);
  assert.match(
    unit,
    /ExecStart="\/home\/dev\/\.nvm\/versions\/node\/v20\/bin\/node" "\/home\/dev\/my repo\/gemini-watch\/src\/relay\/index\.mjs"/,
  );
  assert.match(unit, /Environment="EXEC_SHELL=\/bin\/zsh"/);
  assert.match(unit, /Environment="GEMINI_WATCH_STATE_DIR=\/home\/dev\/\.state\/gw"/);

  const plist = renderLaunchdPlist({
    nodePath: "/opt/homebrew/bin/node",
    repoRoot: "/Users/alice/repo/gemini-watch",
    stateDir: "/Users/alice/Library/Application Support/gemini-watch",
    homeDir: "/Users/alice",
    port: 8710,
    execEnabled: "1",
    shell: "/bin/zsh",
  });
  assert.match(plist, /<string>local\.gemini-watch\.relay<\/string>/);
  assert.match(plist, /\/opt\/homebrew\/bin/);
  assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.match(plist, /<key>ThrottleInterval<\/key>\s*<integer>2<\/integer>/);

  const sup = renderWindowsSupervisorScript({
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
    relayEntry: "C:\\Users\\Alice\\repo\\gemini-watch\\src\\relay\\index.mjs",
    stateDir: "C:\\Users\\Alice\\AppData\\Local\\gemini-watch",
    port: 8710,
    execEnabled: "1",
    execShell: "",
  });
  assert.match(sup, /supervisor\.pid/);
  assert.match(sup, /windowsHide:\s*true/);
  assert.match(sup, /fs\.closeSync\(logFd\)/);

  const xml = renderWindowsTaskXml({
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
    supervisorPath: "C:\\Users\\Alice\\AppData\\Local\\gemini-watch\\relay-supervisor.mjs",
    repoRoot: "C:\\Users\\Alice\\repo\\gemini-watch",
    userId: "S-1-5-21-12345-67890",
  });
  assert.match(xml, /<Triggers \/>/);
  assert.doesNotMatch(xml, /<LogonTrigger>/);
  assert.match(xml, /<DisallowStartIfOnBatteries>false<\/DisallowStartIfOnBatteries>/);
  assert.match(xml, /<StopIfGoingOnBatteries>false<\/StopIfGoingOnBatteries>/);
  assert.match(xml, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/);
  assert.match(xml, /<UserId>S-1-5-21-12345-67890<\/UserId>/);
  assert.match(xml, /conhost\.exe/);
  assert.match(xml, /--headless &quot;C:\\Program Files\\nodejs\\node\.exe&quot;/);

  const xmlAutostart = renderWindowsTaskXml({
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
    supervisorPath: "C:\\Users\\Alice\\AppData\\Local\\gemini-watch\\relay-supervisor.mjs",
    repoRoot: "C:\\Users\\Alice\\repo\\gemini-watch",
    userId: "S-1-5-21-12345-67890",
    autostart: true,
  });
  assert.match(xmlAutostart, /<LogonTrigger>\r\n\s*<Enabled>true<\/Enabled>/);
  assert.match(xmlAutostart, /<LogonTrigger>[\s\S]*<UserId>S-1-5-21-12345-67890<\/UserId>/);

  const bomBuf = encodeUtf16LeWithBom(xml);
  assert.equal(bomBuf[0], 0xff);
  assert.equal(bomBuf[1], 0xfe);

  const unitWithExtra = renderSystemdUnit({
    nodePath: "/usr/bin/node",
    repoRoot: "/home/dev/gemini-watch",
    extraRelayModules: "/home/dev/plugins/relay",
  });
  assert.match(
    unitWithExtra,
    /Environment="GEMINI_WATCH_EXTRA_RELAY_MODULES=\/home\/dev\/plugins\/relay"/,
  );
  const plistWithExtra = renderLaunchdPlist({
    nodePath: "/opt/homebrew/bin/node",
    repoRoot: "/Users/alice/gemini-watch",
    stateDir: "/Users/alice/Library/Application Support/gemini-watch",
    homeDir: "/Users/alice",
    extraRelayModules: "/Users/alice/plugins/relay",
  });
  assert.match(
    plistWithExtra,
    /<key>GEMINI_WATCH_EXTRA_RELAY_MODULES<\/key>\s*<string>\/Users\/alice\/plugins\/relay<\/string>/,
  );
  const supWithExtra = renderWindowsSupervisorScript({
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
    relayEntry: "C:\\Users\\Alice\\repo\\gemini-watch\\src\\relay\\index.mjs",
    stateDir: "C:\\Users\\Alice\\AppData\\Local\\gemini-watch",
    extraRelayModules: "C:\\Users\\Alice\\plugins\\relay",
  });
  assert.match(supWithExtra, /GEMINI_WATCH_EXTRA_RELAY_MODULES/);
});

test("Relay auto-discovers external modules from stateDir/modules/relay and GEMINI_WATCH_EXTRA_RELAY_MODULES (including symlinks)", async () => {
  const work = makeTempDir("gw-ext-relay-");
  const stateDir = path.join(work, "state");
  const stateModDir = path.join(stateDir, "modules", "relay", "ext-state");
  const realExtDir = path.join(work, "real-ext");
  const extraRoot = path.join(work, "extra-root");
  const dupBuiltinDir = path.join(extraRoot, "exec");
  fs.mkdirSync(stateModDir, { recursive: true });
  fs.mkdirSync(realExtDir, { recursive: true });
  fs.mkdirSync(dupBuiltinDir, { recursive: true });

  fs.writeFileSync(
    path.join(stateModDir, "index.mjs"),
    `export default {
      name: "ext-state",
      order: 60,
      register(ctx) {
        ctx.addRoute("GET", "/api/ext-state", (_req, res) => {
          ctx.http.sendJSON(res, 200, { ok: true, from: "state" });
        });
      },
    };\n`,
  );
  fs.writeFileSync(
    path.join(realExtDir, "index.mjs"),
    `export default {
      name: "ext-linked",
      order: 61,
      register(ctx) {
        ctx.addRoute("GET", "/api/ext-linked", (_req, res) => {
          ctx.http.sendJSON(res, 200, { ok: true, from: "linked" });
        });
      },
    };\n`,
  );
  fs.symlinkSync(realExtDir, path.join(extraRoot, "ext-linked"), "dir");
  fs.writeFileSync(
    path.join(dupBuiltinDir, "index.mjs"),
    `export default {
      name: "exec",
      order: 99,
      register() {
        throw new Error("duplicate built-in module must not load");
      },
    };\n`,
  );

  const relay = await startInProcessRelay({
    stateDir,
    env: {
      GEMINI_WATCH_EXTRA_RELAY_MODULES: extraRoot,
      GEMINI_WATCH_NO_EXTERNAL_MODULES: "",
    },
  });
  try {
    assert.ok(relay.modules.includes("exec"));
    assert.ok(relay.modules.includes("ext-state"));
    assert.ok(relay.modules.includes("ext-linked"));

    const healthRes = await rawHttpRequest({ port: relay.port, reqPath: "/health" });
    assert.equal(healthRes.status, 200);
    const healthJson = JSON.parse(healthRes.text);
    assert.ok(healthJson.modules.includes("ext-state"));
    assert.ok(healthJson.modules.includes("ext-linked"));

    const stateRes = await rawHttpRequest({
      port: relay.port,
      reqPath: "/api/ext-state",
      headers: { "X-Gemini-Watch-Token": relay.token },
    });
    assert.equal(stateRes.status, 200);
    assert.equal(JSON.parse(stateRes.text).from, "state");

    const linkedRes = await rawHttpRequest({
      port: relay.port,
      reqPath: "/api/ext-linked",
      headers: { "X-Gemini-Watch-Token": relay.token },
    });
    assert.equal(linkedRes.status, 200);
    assert.equal(JSON.parse(linkedRes.text).from, "linked");
  } finally {
    await relay.stop();
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("Windows non-system drive repo paths are allowed by default while system drive boundaries remain enforced", () => {
  const winEnv = { SystemDrive: "C:", SystemRoot: "C:\\Windows" };
  assert.equal(
    isWindowsNonSystemDrivePath("E:\\repo\\gemini-watch", { platform: "win32", env: winEnv }),
    true,
  );
  assert.equal(
    isWindowsNonSystemDrivePath("\\\\?\\e:\\repo\\gemini-watch", {
      platform: "win32",
      env: winEnv,
    }),
    true,
  );
  assert.equal(
    isWindowsNonSystemDrivePath("C:\\Windows\\System32", { platform: "win32", env: winEnv }),
    false,
  );
  assert.equal(
    isWindowsNonSystemDrivePath("\\\\server\\share\\repo", { platform: "win32", env: winEnv }),
    false,
  );
  assert.equal(
    isWindowsNonSystemDrivePath("E:\\repo\\gemini-watch", { platform: "linux", env: winEnv }),
    false,
  );

  const okDirStat = () => ({ isDirectory: () => true });

  // 非系统盘 E:\repo\gemini-watch 默认放行
  const allowedDrive = resolveDirInsideRoots("E:\\repo\\gemini-watch", {
    defaultCwd: "C:\\Users\\Alice",
    allowedRoots: ["C:\\Users\\Alice"],
    platform: "win32",
    allowNonSystemDrives: true,
    env: winEnv,
    homeDir: "C:\\Users\\Alice",
    statSync: okDirStat,
  });
  assert.equal(allowedDrive.ok, true);
  assert.equal(allowedDrive.cwd, "E:\\repo\\gemini-watch");

  // 系统盘非允许目录（C:\Windows）仍被拒绝
  const blockedSys = resolveDirInsideRoots("C:\\Windows", {
    defaultCwd: "C:\\Users\\Alice",
    allowedRoots: ["C:\\Users\\Alice"],
    platform: "win32",
    allowNonSystemDrives: true,
    env: winEnv,
    homeDir: "C:\\Users\\Alice",
    statSync: okDirStat,
  });
  assert.equal(blockedSys.ok, false);
  assert.equal(blockedSys.error, "cwd_not_allowed");

  // 非系统盘上的软链逃逸到 C:\Windows 仍会被 realpath 校验拦截
  const blockedSymlink = resolveDirInsideRoots("E:\\repo\\link-to-win", {
    defaultCwd: "C:\\Users\\Alice",
    allowedRoots: ["C:\\Users\\Alice"],
    platform: "win32",
    allowNonSystemDrives: true,
    env: winEnv,
    homeDir: "C:\\Users\\Alice",
    statSync: okDirStat,
    resolveRealpath: () => "C:\\Windows",
  });
  assert.equal(blockedSymlink.ok, false);
  assert.equal(blockedSymlink.error, "cwd_not_allowed");

  // 显式配置 PACK_ALLOWED_ROOTS 时关闭非系统盘自动放行
  const cfgDefaultWin = loadConfig({
    platform: "win32",
    env: { SystemDrive: "C:", LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local" },
    repoRoot: "E:\\repo\\gemini-watch",
  });
  assert.equal(cfgDefaultWin.packAllowNonSystemDrives, true);

  const cfgExplicitWin = loadConfig({
    platform: "win32",
    env: {
      SystemDrive: "C:",
      LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
      PACK_ALLOWED_ROOTS: "C:\\Users\\Alice",
    },
  });
  assert.equal(cfgExplicitWin.packAllowNonSystemDrives, false);
});

test("resolveDefaultPatchScanDirs detects Windows browser default download directories and Known Folder Downloads", () => {
  assert.deepEqual(resolveDefaultPatchScanDirs({ platform: "linux" }), ["~/Downloads"]);
  assert.deepEqual(resolveDefaultPatchScanDirs({ platform: "darwin" }), ["~/Downloads"]);

  assert.equal(
    parseWindowsRegQueryValue(
      "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders\r\n" +
        "    {374DE290-123F-4565-9164-39C4925E467B}    REG_EXPAND_SZ    D:\\My Downloads\r\n",
    ),
    "D:\\My Downloads",
  );
  assert.equal(
    expandWindowsEnvVars("%USERPROFILE%\\Downloads", {}, "C:\\Users\\Alice"),
    "C:\\Users\\Alice\\Downloads",
  );

  const winEnv = {
    LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
    APPDATA: "C:\\Users\\Alice\\AppData\\Roaming",
    USERPROFILE: "C:\\Users\\Alice",
  };
  const fakeFiles = new Map([
    [
      "C:\\Users\\Alice\\AppData\\Local\\Google\\Chrome\\User Data\\Local State",
      JSON.stringify({ profile: { last_used: "Profile 2" } }),
    ],
    [
      "C:\\Users\\Alice\\AppData\\Local\\Google\\Chrome\\User Data\\Profile 2\\Preferences",
      JSON.stringify({ download: { default_directory: "E:\\BrowserDownloads" } }),
    ],
    [
      "C:\\Users\\Alice\\AppData\\Local\\Microsoft\\Edge\\User Data\\Default\\Preferences",
      JSON.stringify({ download: { default_directory: "e:\\browserdownloads" } }),
    ],
    [
      "C:\\Users\\Alice\\AppData\\Roaming\\Mozilla\\Firefox\\profiles.ini",
      "[Install123]\nDefault=Profiles/abc.default\n",
    ],
    [
      "C:\\Users\\Alice\\AppData\\Roaming\\Mozilla\\Firefox\\Profiles\\abc.default\\prefs.js",
      'user_pref("browser.download.folderList", 2);\nuser_pref("browser.download.dir", "F:\\\\FFDownloads");\n',
    ],
  ]);
  const existingDirs = new Set([
    "e:\\browserdownloads",
    "f:\\ffdownloads",
    "d:\\win downloads",
    "c:\\users\\alice\\downloads",
  ]);
  const dirs = resolveDefaultPatchScanDirs({
    platform: "win32",
    env: winEnv,
    homeDir: "C:\\Users\\Alice",
    readFileSync: (filePath) => {
      const hit = fakeFiles.get(filePath);
      if (hit === undefined) {
        const err = new Error("ENOENT");
        err.code = "ENOENT";
        throw err;
      }
      return hit;
    },
    statSync: (dirPath) => {
      if (existingDirs.has(String(dirPath).toLowerCase())) {
        return { isDirectory: () => true };
      }
      const err = new Error("ENOENT");
      err.code = "ENOENT";
      throw err;
    },
    queryWindowsDownloadsDir: () => "D:\\Win Downloads",
  });

  assert.deepEqual(dirs, [
    "E:\\BrowserDownloads",
    "F:\\FFDownloads",
    "D:\\Win Downloads",
    "C:\\Users\\Alice\\Downloads",
  ]);

  // 全部候选目录均不存在时回退至 ~/Downloads
  const fallbackDirs = resolveDefaultPatchScanDirs({
    platform: "win32",
    env: winEnv,
    homeDir: "C:\\Users\\Alice",
    readFileSync: () => {
      throw new Error("ENOENT");
    },
    statSync: () => {
      throw new Error("ENOENT");
    },
    queryWindowsDownloadsDir: () => null,
  });
  assert.deepEqual(fallbackDirs, ["~/Downloads"]);
});

test("GET /health reports hostname, platform, and optional GEMINI_WATCH_LABEL", async () => {
  const stateDir = makeTempDir("gw-health-label-");
  const relay = await startInProcessRelay({
    stateDir,
    env: {
      ...process.env,
      GEMINI_WATCH_STATE_DIR: stateDir,
      GEMINI_WATCH_LABEL: "  cloud-gpu\n01  ",
    },
  });
  try {
    const res = await rawHttpRequest({ port: relay.port, reqPath: "/health" });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.text);
    assert.equal(body.ok, true);
    assert.equal(body.hostname, os.hostname());
    assert.equal(body.platform, process.platform);
    assert.equal(body.label, "cloud-gpu 01");

    const rootRes = await rawHttpRequest({ port: relay.port, reqPath: "/" });
    assert.equal(rootRes.status, 200);
    assert.match(rootRes.text, /label:\s+cloud-gpu 01/);
  } finally {
    await relay.stop();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("yadm / detached-worktree git repo supports repo-pack, patch-apply, and allowedRoots enforcement", async () => {
  assert.deepEqual(
    parseGitConfigCore(`
[core]
	repositoryformatversion = 0
	bare = false
	worktree = "/home/alice/my dir" # trailing comment
[status]
	showUntrackedFiles = no
`),
    { bare: false, worktree: "/home/alice/my dir" },
  );
  assert.deepEqual(
    parseGitConfigCore(`[core]\n\tbare = true\n[core "extra"]\n\tworktree = /ignored\n`),
    { bare: true, worktree: null },
  );

  const root = makeTempDir("gw-yadm-");
  const outside = makeTempDir("gw-yadm-outside-");
  const fakeHome = path.join(root, "home");
  const yadmRepo = path.join(fakeHome, ".local", "share", "yadm", "repo.git");
  const escapeRepo = path.join(root, "escape", "repo.git");
  fs.mkdirSync(yadmRepo, { recursive: true });
  fs.mkdirSync(escapeRepo, { recursive: true });

  try {
    // 1. 初始化真实的 yadm 风格仓库（core.bare = false + core.worktree = fakeHome）
    await runGitSync(["init", "--bare", yadmRepo], fakeHome);
    await runGitSync(["--git-dir", yadmRepo, "config", "core.bare", "false"], fakeHome);
    await runGitSync(["--git-dir", yadmRepo, "config", "core.worktree", fakeHome], fakeHome);
    await runGitSync(["--git-dir", yadmRepo, "config", "status.showUntrackedFiles", "no"], fakeHome);
    await runGitSync(["--git-dir", yadmRepo, "config", "user.email", "test@example.com"], fakeHome);
    await runGitSync(["--git-dir", yadmRepo, "config", "user.name", "Test"], fakeHome);

    fs.writeFileSync(path.join(fakeHome, ".bashrc"), "export PATH=$PATH:/usr/local/bin\nexport FOO=1\n");
    fs.mkdirSync(path.join(fakeHome, ".config", "demo"), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, ".config", "demo", "app.conf"), "mode=dev\n");
    fs.writeFileSync(path.join(fakeHome, "untracked-secret.txt"), "do not pack me\n");

    await runGitSync(
      ["--git-dir", yadmRepo, "--work-tree", fakeHome, "add", ".bashrc", ".config/demo/app.conf"],
      fakeHome,
    );
    await runGitSync(
      ["--git-dir", yadmRepo, "--work-tree", fakeHome, "commit", "-m", "init dotfiles"],
      fakeHome,
    );

    // 修改已跟踪文件但不提交，验证打包会读取实时 worktree 内容
    fs.writeFileSync(
      path.join(fakeHome, ".bashrc"),
      "export PATH=$PATH:/usr/local/bin\nexport FOO=2\n",
    );

    const ctx = resolveGitRepoContext(yadmRepo);
    assert.equal(ctx.kind, "git-worktree");
    assert.equal(ctx.isGit, true);
    assert.equal(ctx.isBareGit, false);
    assert.equal(ctx.isDetachedWorktree, true);
    assert.equal(ctx.workTree, fs.realpathSync(fakeHome));

    // 也验证相对路径 core.worktree（相对 GIT_DIR）
    await runGitSync(["--git-dir", yadmRepo, "config", "core.worktree", "../../../.."], fakeHome);
    const relCtx = resolveGitRepoContext(yadmRepo);
    assert.equal(relCtx.kind, "git-worktree");
    assert.equal(relCtx.workTree, fs.realpathSync(fakeHome));

    // 2. packRepoArchive 仅打包已跟踪文件且包含未提交改动，不打包 $HOME 未跟踪文件或 .git 内部文件
    const packed = await packRepoArchive(yadmRepo);
    assert.equal(packed.ok, true);
    assert.equal(packed.mode, "git-worktree");
    assert.equal(packed.filename, "yadm.zip");
    assert.equal(packed.files, 2);
    const zipEntries = listZipEntries(packed.buffer);
    assert.ok(zipEntries.includes("yadm/.bashrc"));
    assert.ok(zipEntries.includes("yadm/.config/demo/app.conf"));
    assert.ok(!zipEntries.some((n) => n.includes("untracked-secret.txt") || n.includes("HEAD")));

    // 3. 构造指向允许根目录之外的逃逸 detached-worktree 仓库
    await runGitSync(["init", "--bare", escapeRepo], root);
    await runGitSync(["--git-dir", escapeRepo, "config", "core.bare", "false"], root);
    await runGitSync(["--git-dir", escapeRepo, "config", "core.worktree", outside], root);

    // 4. 启动 Relay 验证 HTTP 端到端流程（/api/repos, /api/repos/pack, /api/patches/inspect, /api/patches/apply）
    const relay = await startInProcessRelay({
      env: {
        EXEC_CWD: root,
        EXEC_ALLOWED_ROOTS: root,
        PACK_ALLOWED_ROOTS: root,
        PACK_SCAN_ROOTS: path.join(root, "empty-scan"),
        PATCH_SCAN_DIRS: path.join(root, "downloads"),
      },
    });

    try {
      // 注册 yadm 仓库为自定义路径
      const addRes = await fetch(`${relay.baseUrl}/api/repos/custom`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
        body: JSON.stringify({ path: yadmRepo }),
      });
      assert.equal(addRes.status, 200);
      const added = await addRes.json();
      assert.equal(added.item.is_git, true);
      assert.equal(added.item.is_bare_git, false);
      assert.equal(added.item.is_detached_worktree, true);

      // HTTP /api/repos/pack 打包 yadm 仓库成功
      const packRes = await fetch(`${relay.baseUrl}/api/repos/pack`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
        body: JSON.stringify({ path: yadmRepo }),
      });
      assert.equal(packRes.status, 200);
      const packMeta = JSON.parse(packRes.headers.get("x-repo-pack-meta"));
      assert.equal(packMeta.filename, "yadm.zip");
      assert.equal(packMeta.mode, "git-worktree");
      assert.equal(packMeta.files, 2);

      // HTTP /api/repos/pack 拦截 worktree 越界仓库
      const escapePackRes = await fetch(`${relay.baseUrl}/api/repos/pack`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
        body: JSON.stringify({ path: escapeRepo }),
      });
      assert.equal(escapePackRes.status, 403);
      assert.equal((await escapePackRes.json()).error, "cwd_not_allowed");

      // HTTP /api/patches/inspect 自动匹配 # repo: yadm 并校验通过（且提示 .bashrc 有未提交改动）
      const yadmPatch = [
        "# repo: yadm",
        "diff --git a/.bashrc b/.bashrc",
        "--- a/.bashrc",
        "+++ b/.bashrc",
        "@@ -1,2 +1,2 @@",
        " export PATH=$PATH:/usr/local/bin",
        "-export FOO=2",
        "+export FOO=99",
        "diff --git a/.config/demo/new.conf b/.config/demo/new.conf",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/.config/demo/new.conf",
        "@@ -0,0 +1 @@",
        "+enabled=true",
        "",
      ].join("\n");

      const inspectRes = await fetch(`${relay.baseUrl}/api/patches/inspect`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
        body: JSON.stringify({
          patches: [{ filename: "yadm--update-bashrc.patch", content: yadmPatch }],
        }),
      });
      assert.equal(inspectRes.status, 200);
      const inspectData = await inspectRes.json();
      assert.ok(inspectData.repos.some((r) => r.stem === "yadm" && r.is_detached_worktree === true));
      assert.equal(inspectData.results[0].match_status, "matched");
      assert.equal(inspectData.results[0].repo.stem, "yadm");
      assert.equal(inspectData.results[0].check.can_apply, true);
      assert.ok(
        inspectData.results[0].check.dirty_touched_files.some((l) => l.includes(".bashrc")),
      );

      // HTTP /api/patches/apply 真正把补丁应用到 fakeHome（workTree）而非 repo.git 目录内
      const applyRes = await fetch(`${relay.baseUrl}/api/patches/apply`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
        body: JSON.stringify({
          patches: [{ filename: "yadm--update-bashrc.patch", content: yadmPatch }],
        }),
      });
      assert.equal(applyRes.status, 200);
      const applyData = await applyRes.json();
      assert.equal(applyData.ok, true);
      assert.equal(applyData.applied_count, 1);
      assert.equal(
        fs.readFileSync(path.join(fakeHome, ".bashrc"), "utf8"),
        "export PATH=$PATH:/usr/local/bin\nexport FOO=99\n",
      );
      assert.equal(
        fs.readFileSync(path.join(fakeHome, ".config", "demo", "new.conf"), "utf8"),
        "enabled=true\n",
      );
      assert.equal(fs.existsSync(path.join(yadmRepo, ".bashrc")), false);

      // 再次应用同一补丁 -> 被历史记录拦截
      const reapplyRes = await fetch(`${relay.baseUrl}/api/patches/apply`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
        body: JSON.stringify({
          patches: [{ filename: "yadm--update-bashrc.patch", content: yadmPatch }],
        }),
      });
      assert.equal(reapplyRes.status, 409);
      const reapplyData = await reapplyRes.json();
      assert.equal(reapplyData.results[0].error, "already_applied");

      // 手动指定越界 worktree 仓库 -> inspect 拒绝
      const escapeInspectRes = await fetch(`${relay.baseUrl}/api/patches/inspect`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Gemini-Watch-Token": relay.token },
        body: JSON.stringify({
          patches: [
            {
              filename: "escape.patch",
              content: yadmPatch,
              repo_path: escapeRepo,
            },
          ],
        }),
      });
      assert.equal(escapeInspectRes.status, 200);
      const escapeInspectData = await escapeInspectRes.json();
      assert.equal(escapeInspectData.results[0].check.can_apply, false);
      assert.equal(escapeInspectData.results[0].check.error, "cwd_not_allowed");
    } finally {
      await relay.stop();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
