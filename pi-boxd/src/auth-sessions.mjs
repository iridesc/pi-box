// 服务端会话存储（票 #376 / 票 #528）：登录状态存 durable 文档 AuthSessionsDoc
// （原 <dir>/auth-sessions.json）。token 本体只存在于 cookie 里，落库只有 sha256
// 哈希 —— 拖库拿不到可用会话（安全口径与文件时代一致，AC-6）。
// 票 #528：读-改-写放进同一个 commit（Session 提交线串行），原来的手写写队列
// （withDirQueue，票 #406）随之删除；时间/TTL 仍显式注入，便于测试。
import { createHash, randomBytes } from "node:crypto";
import {
  AuthSessionsDoc,
  snapshotConfigDoc,
  updateSingletonDoc,
} from "./config-docs.mjs";

// 会话滑动过期时长（票 #376 AC-2）：校验成功即续期。模块顶部导出，测试用 ttlMs 覆盖。
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// 续期写库节流阀（票 #406）：每个请求都续期一次会把登录态的并发请求压垮，
// 距上次落库的 lastSeenAt 不足该间隔时只返回续期后的会话对象，不落库。
export const RENEW_WRITE_INTERVAL_MS = 60 * 1000;

export function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

function iso(ms) {
  return new Date(ms).toISOString();
}

/** 读全部会话（sha256 哈希 → 会话）；文档无值 = 还没有任何会话，是正常初始态。 */
export async function loadSessions() {
  const sessions = (await snapshotConfigDoc(AuthSessionsDoc))?.sessions;
  return sessions && typeof sessions === "object" ? sessions : {};
}

/** 创建会话，返回 { token, session }。token 是 randomBytes(32) 的 base64url，只在此处和 cookie 中出现。 */
export async function createSession({ username, now = Date.now(), ttlMs = SESSION_TTL_MS } = {}) {
  const token = randomBytes(32).toString("base64url");
  const key = hashToken(token);
  const session = { username, createdAt: iso(now), lastSeenAt: iso(now), expiresAt: iso(now + ttlMs) };
  await updateSingletonDoc(AuthSessionsDoc, (draft) => {
    draft.sessions[key] = session;
  });
  return { token, session };
}

/** 滑动续期（纯函数）：刷新 lastSeenAt 与 expiresAt。 */
export function renewSession(session, { now = Date.now(), ttlMs = SESSION_TTL_MS } = {}) {
  return { ...session, lastSeenAt: iso(now), expiresAt: iso(now + ttlMs) };
}

/** 校验并滑动续期：成功返回续期后的会话对象；不存在或已过期返回 null（过期条目顺手清掉）。
 * renewIntervalMs 控制落库节流：距上次 lastSeenAt 不足该间隔时不写库（返回值仍已续期）。 */
export async function validateSession(
  token,
  { now = Date.now(), ttlMs = SESSION_TTL_MS, renewIntervalMs = RENEW_WRITE_INTERVAL_MS } = {},
) {
  if (typeof token !== "string" || token === "") return null;
  const key = hashToken(token);
  let result = null;
  await updateSingletonDoc(AuthSessionsDoc, (draft) => {
    const sessions = draft.sessions && typeof draft.sessions === "object" ? draft.sessions : {};
    const session = sessions[key];
    if (!session) return;
    if (Date.parse(session.expiresAt) <= now) {
      delete draft.sessions[key];
      return;
    }
    const renewed = renewSession(session, { now, ttlMs });
    if (now - Date.parse(session.lastSeenAt) >= renewIntervalMs) {
      draft.sessions[key] = renewed;
    }
    result = renewed;
  });
  return result;
}

/** 删除会话；返回是否真的删掉了。 */
export async function deleteSession(token) {
  const key = hashToken(token);
  let deleted = false;
  await updateSingletonDoc(AuthSessionsDoc, (draft) => {
    if (!(key in (draft.sessions ?? {}))) return;
    delete draft.sessions[key];
    deleted = true;
  });
  return deleted;
}

/** 清理过期条目，返回删除数量。 */
export async function pruneExpiredSessions({ now = Date.now() } = {}) {
  let removed = 0;
  await updateSingletonDoc(AuthSessionsDoc, (draft) => {
    for (const [key, session] of Object.entries(draft.sessions ?? {})) {
      if (Date.parse(session.expiresAt) <= now) {
        delete draft.sessions[key];
        removed += 1;
      }
    }
  });
  return removed;
}