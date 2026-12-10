import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

export function parseJSON(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

export async function appendJsonl(filePath, record) {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  await fs.promises.appendFile(filePath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

export function writeJsonAtomic(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      /* ignore cleanup error */
    }
    throw err;
  }
}

/**
 * 读取 JSONL 文件中匹配指定 conversationId 的最后 `limit` 条记录（按时间正序返回），
 * 同时返回匹配总数 `total`。
 */
export async function readTailMatchingJsonl(filePath, { conversationId, limit = 10, filterFn } = {}) {
  if (!filePath || !fs.existsSync(filePath)) return { records: [], total: 0 };
  const hasConvId = typeof conversationId === "string" && conversationId.length > 0;
  const escapedId = hasConvId ? JSON.stringify(conversationId).slice(1, -1) : null;
  const matched = [];
  let total = 0;

  const stream = fs.createReadStream(filePath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (escapedId && !trimmed.includes(escapedId)) continue;
      let record;
      try {
        record = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!record || typeof record !== "object") continue;
      if (hasConvId && record.conversation_id !== conversationId) continue;
      if (filterFn && !filterFn(record)) continue;
      total += 1;
      if (limit > 0) {
        matched.push(record);
        if (matched.length > limit) matched.shift();
      }
    }
  } catch (err) {
    if (err?.code === "ENOENT") return { records: [], total: 0 };
    throw err;
  } finally {
    rl.close();
    stream.destroy();
  }
  return { records: matched, total };
}

export function loadToken(tokenPath) {
  try {
    const existing = fs.readFileSync(tokenPath, "utf8").trim();
    if (/^[0-9a-f]{48}$/.test(existing)) {
      return existing;
    }
  } catch (err) {
    if (err?.code !== "ENOENT") {
      // 文件损坏或不可读时重新生成
    }
  }
  const token = crypto.randomBytes(24).toString("hex");
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
  fs.writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });
  return token;
}

export function tokenMatches(given, expected) {
  if (!expected || typeof expected !== "string" || typeof given !== "string" || given.length === 0) {
    return false;
  }
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
