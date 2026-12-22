// 服务端会话存储（票 #376）：登录状态落盘 <dir>/auth-sessions.json。
// token 本体只存在于 cookie 里，落盘只有 sha256 哈希 —— 拖库拿不到可用会话。
// 所有函数显式接收目录/时间/TTL，不读全局状态，便于测试注入。
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

// 会话滑动过期时长（票 #376 AC-2）：校验成功即续期。模块顶部导出，测试用 ttlMs 覆盖。
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// 续期写盘节流阀（票 #406）：每个请求都重写整份会话文件会把登录态的并发请求压垮，
// 距上次落盘的 lastSeenAt 不足该间隔时只返回续期后的会话对象，不落盘。
export const RENEW_WRITE_INTERVAL_MS = 60 * 1000;

// 同一数据目录的「读-改-写」必须互斥：没有这个队列，并发请求会各自读旧快照、
// 各自写回，丢掉彼此新建/续期的会话（票 #406）。
const writeQueues = new Map();

function withDirQueue(dir, task) {
  const previous = writeQueues.get(dir) ?? Promise.resolve();
  const current = previous.then(task, task);
  // 队列只跟踪完成态，不传播失败：一个请求写盘报错不能卡住后续请求。
  writeQueues.set(
    dir,
    current.then(
      () => {},
      () => {},
    ),
  );
  return current;
}

export function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

function sessionsFile(dir) {
  return join(dir, "auth-sessions.json");
}

function iso(ms) {
  return new Date(ms).toISOString();
}

export async function loadSessions(dir) {
  try {
    return JSON.parse(await readFile(sessionsFile(dir), "utf8"));
  } catch (error) {
    // 文件不存在 = 还没有任何会话，是正常初始态。
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

export async function saveSessions(dir, sessions) {
  await mkdir(dir, { recursive: true });
  // 临时文件名必须每次唯一：同进程并发落盘时，先 rename 走的那个会把固定名字的
  // 临时文件抽掉，其他请求 rename 直接 ENOENT → 误判未认证 401（票 #406）。
  const temporary = `${sessionsFile(dir)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(temporary, `${JSON.stringify(sessions, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
  await rename(temporary, sessionsFile(dir));
}

/** 创建会话，返回 { token, session }。token 是 randomBytes(32) 的 base64url，只在此处和 cookie 中出现。 */
export async function createSession(dir, { username, now = Date.now(), ttlMs = SESSION_TTL_MS } = {}) {
  const token = randomBytes(32).toString("base64url");
  return withDirQueue(dir, async () => {
    const sessions = await loadSessions(dir);
    const session = { username, createdAt: iso(now), lastSeenAt: iso(now), expiresAt: iso(now + ttlMs) };
    sessions[hashToken(token)] = session;
    await saveSessions(dir, sessions);
    return { token, session };
  });
}

/** 滑动续期（纯函数）：刷新 lastSeenAt 与 expiresAt。 */
export function renewSession(session, { now = Date.now(), ttlMs = SESSION_TTL_MS } = {}) {
  return { ...session, lastSeenAt: iso(now), expiresAt: iso(now + ttlMs) };
}

/** 校验并滑动续期：成功返回续期后的会话对象；不存在或已过期返回 null（过期条目顺手清掉）。
 * renewIntervalMs 控制落盘节流：距上次 lastSeenAt 不足该间隔时不写盘（返回值仍已续期）。 */
export async function validateSession(
  dir,
  token,
  { now = Date.now(), ttlMs = SESSION_TTL_MS, renewIntervalMs = RENEW_WRITE_INTERVAL_MS } = {},
) {
  if (typeof token !== "string" || token === "") return null;
  return withDirQueue(dir, async () => {
    const sessions = await loadSessions(dir);
    const key = hashToken(token);
    const session = sessions[key];
    if (!session) return null;
    if (Date.parse(session.expiresAt) <= now) {
      delete sessions[key];
      await saveSessions(dir, sessions);
      return null;
    }
    const renewed = renewSession(session, { now, ttlMs });
    if (now - Date.parse(session.lastSeenAt) < renewIntervalMs) return renewed;
    sessions[key] = renewed;
    await saveSessions(dir, sessions);
    return renewed;
  });
}

/** 删除会话；返回是否真的删掉了。 */
export async function deleteSession(dir, token) {
  return withDirQueue(dir, async () => {
    const sessions = await loadSessions(dir);
    const key = hashToken(token);
    if (!(key in sessions)) return false;
    delete sessions[key];
    await saveSessions(dir, sessions);
    return true;
  });
}

/** 清理过期条目，返回删除数量。 */
export async function pruneExpiredSessions(dir, { now = Date.now() } = {}) {
  return withDirQueue(dir, async () => {
    const sessions = await loadSessions(dir);
    let removed = 0;
    for (const [key, session] of Object.entries(sessions)) {
      if (Date.parse(session.expiresAt) <= now) {
        delete sessions[key];
        removed += 1;
      }
    }
    if (removed > 0) await saveSessions(dir, sessions);
    return removed;
  });
}