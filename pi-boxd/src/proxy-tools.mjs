// 服务代理工具（票 #610）：proxy_route / proxy_release / proxy_list。
//
// 为什么是独立扩展（与 report-tools 同一模式）：
//   Agent 会话创建时会 `extensions: { remove: [pi-box] }` 隔离主会话能力，
//   而申请代理路由的主力恰恰是 Agent。挂在 pi-box 主扩展上会让它们拿不到。
//   工具仍由 Agent 定义的 `tools` 白名单勾选才可用（未勾选的会话拿不到工具）。
//
// 路由表是进程内单例（proxyRouteTable）：index.mjs 的 /proxy/* 转发层与本扩展
// 共享同一张表，harness 重建也不换表——路由生命周期跟进程走，不跟 harness 走。

import { createHash, randomBytes } from "node:crypto";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { ConversationMeta } from "./conversation-meta.mjs";
import { publicUrl } from "./paths.mjs";
import { createProxyRouteTable, isValidProxyPort } from "./proxy-routes.mjs";

/** 默认租约 300 秒（spec #607：默认 5 分钟）。 */
export const DEFAULT_PROXY_TTL_SECONDS = 300;
/** 随机 token 路由的租约上限：3600 秒（1 小时）。 */
export const RANDOM_ROUTE_MAX_TTL_SECONDS = 3600;
/** 自定义路径路由的租约上限：604800 秒（7 天）。 */
export const CUSTOM_PATH_MAX_TTL_SECONDS = 604_800;
/** 自定义路径短名：单段 [A-Za-z0-9_-]{3,32}（spec #607 形态 B）。 */
export const CUSTOM_PATH_PATTERN = /^[A-Za-z0-9_-]{3,32}$/;
/** 随机 token 长度下限：≥32 字符。24 字节 base64url 恰为 32 字符。 */
const RANDOM_TOKEN_BYTES = 24;
/** 强口令判据（spec #607）：长度 ≥12 且四类字符至少含三类。 */
const PASSWORD_MIN_LENGTH = 12;
const PASSWORD_MIN_CLASSES = 3;

/** 进程内唯一路由表：index.mjs 转发层与工具扩展共用（工厂仍可注入时钟，单测用）。 */
export const proxyRouteTable = createProxyRouteTable();

/** 与转发层 Basic 校验同算法：sha256 hex（proxy-forward.mjs 收的就是这个哈希）。 */
function passwordHashOf(password) {
  return createHash("sha256").update(password).digest("hex");
}

/** 不可猜随机 token：密码学随机源 + base64url（URL 安全字符集）；与既有路由重名即重取。 */
function generateRandomToken(routeTable) {
  for (;;) {
    const token = randomBytes(RANDOM_TOKEN_BYTES).toString("base64url");
    if (!routeTable.has(token)) return token;
  }
}

/** 强口令校验：不满足即抛（带原因），不静默降级（AC-5）。 */
function assertStrongPassword(password) {
  if (typeof password !== "string" || password.length < PASSWORD_MIN_LENGTH) {
    throw new Error(`Password does not meet the strength requirements: at least ${PASSWORD_MIN_LENGTH} characters (rejected, no downgrade allowed)`);
  }
  const classes = [/[A-Z]/, /[a-z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(password)).length;
  if (classes < PASSWORD_MIN_CLASSES) {
    throw new Error(
      `Password does not meet the strength requirements: must contain at least three of upper/lowercase letters, digits, symbols; currently only ${classes} classes present`,
    );
  }
}

const text = (value) => ({ output: [{ type: "text", text: value }] });

const textWithDetails = (value, details) => ({
  output: [{ type: "text", text: value }],
  details,
});

/** 统一的错误出口：工具失败以可读文本返回（不抛到模型上下文外），含纠正提示（AC-11）。 */
function guarded(handler) {
  return async (args, api, ctx) => {
    try {
      return await handler(args, api, ctx);
    } catch (error) {
      return text(`Proxy operation failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
}

/** 会话身份：路由记录要求 conversationId / agentName 为字符串。
 *  project 取创建时刻的会话项目归属（票 #611：GET /api/proxy-routes 直接读表，
 *  不在读取侧回查库；meta 缺失时记 null，与历史会话同口径）。 */
async function sessionIdentity(api, ctx) {
  const conversationId = String(api.conversationId);
  const meta = await api.snapshot(ConversationMeta, api.conversationId, ctx).catch(() => null);
  const agentName = meta?.agentPath ?? meta?.actorName ?? "unknown";
  const project = typeof meta?.project === "string" ? meta.project : null;
  return { conversationId, agentName: String(agentName), project };
}

/** 路由的对外三件套：url（PI_BOX_PUBLIC_URL 拼出；未配置为空并显式说明，AC-9）、
 *  path、expires_at（ISO）。 */
function routeView(record) {
  const base = publicUrl();
  const path = `/proxy/${record.token}`;
  return {
    url: base ? `${base}${path}` : "",
    path,
    port: record.port,
    expires_at: new Date(record.expiresAt).toISOString(),
    token: record.token,
  };
}

/** ttl_seconds 校验：正整数 + 按形态上限（超限报错并回显上限，不静默截断，AC-6）。 */
function resolveTtlSeconds(args, maxSeconds) {
  if (args.ttl_seconds === undefined) return DEFAULT_PROXY_TTL_SECONDS;
  const ttl = args.ttl_seconds;
  if (!Number.isInteger(ttl) || ttl <= 0) {
    throw new Error("ttl_seconds must be a positive integer number of seconds");
  }
  if (ttl > maxSeconds) {
    throw new Error(`ttl_seconds=${ttl} exceeds the lease limit of ${maxSeconds} seconds for this form; use a value <= ${maxSeconds} seconds`);
  }
  return ttl;
}

/** 入参归一：path/user 去首尾空白；password 原样（空白是合法口令字符）。 */
function normalizeInput(args) {
  return {
    path: typeof args.path === "string" ? args.path.trim() : "",
    user: typeof args.user === "string" ? args.user.trim() : "",
    password: typeof args.password === "string" ? args.password : "",
  };
}

function createProxyRouteTool(routeTable) {
  return defineTool({
    name: "proxy_route",
    description:
      "为当前会话申请一条服务代理路由：把本机回环端口暴露为 /proxy/<token> 前缀的公开路径。" +
      "默认形态：不传 path，生成不可猜随机 token（无需账号密码），租约默认 300 秒、上限 3600 秒。" +
      "自定义路径形态：传 path（[A-Za-z0-9_-]{3,32} 单段短名）时必须同时传 user 与 password" +
      "（password 须 ≥12 位且含上/小写字母、数字、符号中至少三类），租约上限 604800 秒（7 天）。" +
      "返回 url（PI_BOX_PUBLIC_URL 拼出）、path、expires_at 与 token。",
    parameters: obj({
      port: int({ description: "本机回环端口（1-65535）" }),
      path: opt(str({ description: "自定义路径短名；省略则生成随机 token" })),
      user: opt(str({ description: "自定义路径形态的 Basic Auth 用户名（传 path 时必填）" })),
      password: opt(str({ description: "自定义路径形态的强口令（传 path 时必填）" })),
      ttl_seconds: opt(int({ description: "租约秒数；默认 300" })),
    }),
    replay: "unsafe",
    execute: guarded(async (args, api, ctx) => {
      const port = args.port;
      if (!isValidProxyPort(port)) {
        throw new Error(`Invalid port: ${String(port)}; must be an integer in 1-65535`);
      }
      const { path, user, password } = normalizeInput(args);
      const custom = path !== "";
      if (custom) {
        if (!CUSTOM_PATH_PATTERN.test(path)) {
          throw new Error("path must match [A-Za-z0-9_-]{3,32} (a single-segment short name without / or other characters)");
        }
        if (!user || !password) {
          const missing = [!user && "user", !password && "password"].filter(Boolean).join(" and ");
          throw new Error(`Custom path routes must provide Basic Auth credentials; missing ${missing}; omit path to use the random-token form without credentials`);
        }
        assertStrongPassword(password);
        if (routeTable.has(path)) {
          throw new Error(`Path "${path}" is already taken; choose another short name`);
        }
      }
      const maxTtl = custom ? CUSTOM_PATH_MAX_TTL_SECONDS : RANDOM_ROUTE_MAX_TTL_SECONDS;
      const ttlSeconds = resolveTtlSeconds(args, maxTtl);
      const token = custom ? path : generateRandomToken(routeTable);
      const identity = await sessionIdentity(api, ctx);
      const record = routeTable.create({
        token,
        port,
        ttlMs: ttlSeconds * 1000,
        ...(custom ? { user, passwordHash: passwordHashOf(password) } : {}),
        conversationId: identity.conversationId,
        agentName: identity.agentName,
        project: identity.project,
      });
      const view = routeView(record);
      const lines = [
        custom ? `已创建自定义路径代理路由：/proxy/${record.token} → 127.0.0.1:${port}（Basic Auth）`
               : `已创建随机 token 代理路由：/proxy/${record.token} → 127.0.0.1:${port}（免凭据）`,
        `path: ${view.path}`,
        view.url ? `url: ${view.url}` : "url: （PI_BOX_PUBLIC_URL 未配置，只能给出 path，不猜对外地址）",
        `expires_at: ${view.expires_at}（租约 ${ttlSeconds} 秒）`,
        `token: ${record.token}`,
      ];
      return textWithDetails(lines.join("\n"), {
        ...view,
        ttl_seconds: ttlSeconds,
        mode: custom ? "custom-path" : "random-token",
        port,
      });
    }),
  });
}

/** 释放入口的键归一：接受裸 token/短名，也接受 /proxy/<token> 形态。 */
function normalizeRouteKey(raw) {
  const key = typeof raw === "string" ? raw.trim() : "";
  if (!key) return "";
  return key.startsWith("/proxy/") ? key.slice("/proxy/".length) : key;
}

function createProxyReleaseTool(routeTable) {
  return defineTool({
    name: "proxy_release",
    description:
      "释放本会话申请的一条代理路由（按 token 或自定义路径，也接受 /proxy/<token> 形态）。" +
      "释放后访问该 URL 立即返回 404。只能释放自己会话申请的路由。",
    parameters: obj({
      token: opt(str({ description: "路由 token（随机形态的生成值或自定义短名）" })),
      path: opt(str({ description: "路由路径；与 token 二选一" })),
    }),
    replay: "unsafe",
    execute: guarded(async (args, api, ctx) => {
      const token = normalizeRouteKey(args.token) || normalizeRouteKey(args.path);
      if (!token) {
        throw new Error("Provide the route to release: at least one of token or path");
      }
      const record = routeTable.find(token);
      if (!record) {
        throw new Error(`Route "${token}" not found (maybe already released or expired)`);
      }
      const identity = await sessionIdentity(api, ctx);
      if (record.conversationId !== identity.conversationId) {
        throw new Error(`Route "${token}" belongs to another conversation; this conversation can only release its own routes`);
      }
      routeTable.release(token);
      return text(`已释放路由「${token}」（/proxy/${token}），该 URL 现在返回 404。`);
    }),
  });
}

function createProxyListTool(routeTable) {
  return defineTool({
    name: "proxy_list",
    description: "列出本会话当前仍有效的代理路由（url/path/port/expires_at/剩余租约）。不列出其它会话的路由。",
    parameters: obj({}),
    replay: "safe",
    execute: guarded(async (args, api, ctx) => {
      const identity = await sessionIdentity(api, ctx);
      const now = routeTable.nowMs();
      const mine = routeTable
        .list()
        .filter((record) => record.conversationId === identity.conversationId && now < record.expiresAt);
      if (mine.length === 0) {
        return text("本会话当前没有仍有效的代理路由。");
      }
      const lines = mine.map((record) => {
        const view = routeView(record);
        const remaining = Math.max(0, Math.round((record.expiresAt - now) / 1000));
        return (
          `- path: ${view.path} → 127.0.0.1:${record.port}` +
          ` · url: ${view.url || "（PI_BOX_PUBLIC_URL 未配置，只给 path）"}` +
          ` · expires_at: ${view.expires_at} · 剩余租约 ${remaining} 秒`
        );
      });
      const details = mine.map((record) => {
        const view = routeView(record);
        return { ...view, ttl_remaining_seconds: Math.max(0, Math.round((record.expiresAt - now) / 1000)) };
      });
      return textWithDetails(`本会话当前有 ${mine.length} 条有效代理路由：\n${lines.join("\n")}`, details);
    }),
  });
}

/**
 * 创建代理工具扩展。routeTable 可注入（单测用可控时钟的表）；
 * 生产默认用进程内单例 proxyRouteTable。
 */
export function createProxyToolsExtension({ routeTable = proxyRouteTable } = {}) {
  return defineExtension({
    name: "pi-box-proxy",
    tools: [createProxyRouteTool(routeTable), createProxyReleaseTool(routeTable), createProxyListTool(routeTable)],
  });
}

/** 生产扩展实例（harness.mjs / index.mjs 装配用）。 */
export const ProxyExtension = createProxyToolsExtension();

/** 工具名清单（供白名单配置 / 诊断）。 */
export const PROXY_TOOL_NAMES = ["proxy_route", "proxy_release", "proxy_list"];

/** 会话被删除时的保底回收（票 #610 AC-10）：按会话 id 释放其全部路由。 */
export function releaseProxyRoutesForConversations(conversationIds) {
  const removed = [];
  for (const rawId of conversationIds ?? []) {
    removed.push(...proxyRouteTable.releaseByConversation(String(rawId)));
  }
  return removed;
}