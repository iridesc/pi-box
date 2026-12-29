// 服务代理路由表（票 #608 AC-1）：纯逻辑、可注入时钟，进程内存态。
// token → 目标 127.0.0.1 端口 + 租约 + 可选 Basic 凭据哈希。
// 进程重启即清空（跨进程持久化明确不在本票范围内）。
//
// 安全口径：表里只存 passwordHash（sha256 hex，与 auth-sessions.mjs 的
// hashToken 同算法）；创建入口拒绝携带明文 password，保证明文口令
// 不会进路由表、快照或日志。

/** 路由记录：{ token, port, expiresAt, user?, passwordHash?, conversationId, agentName, project, createdAt }。
 *  时间字段是毫秒数（进程内比较用）；对外 API 的快照形状由后续票决定。
 *  project 是创建时刻的会话所属项目（票 #611：与 conversationId / agentName
 *  同一时刻的去规范化身份，GET /api/proxy-routes 直接读表，不在读取侧回查库）。 */

/** 校验端口：整数且在合法范围内（AC-5 的 404 判定同源）。 */
export function isValidProxyPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * 创建路由表。
 * @param {{ now?: () => number }} options 时钟注入点（测试用短 TTL / 假时钟，AC-7）
 */
export function createProxyRouteTable({ now = Date.now } = {}) {
  const routes = new Map();

  const table = {
    /** 新建路由，返回冻结的记录。同 token 重复创建 = 覆盖旧路由（续租语义）。
     *  非法输入直接抛出（入口严格校验，不带隐式兜底进表）。 */
    create(input) {
      const { token, port, ttlMs, user, passwordHash, conversationId, agentName, project } = input;
      if (typeof token !== "string" || token.length === 0) {
        throw new Error("proxy route: token must be a non-empty string");
      }
      if (!isValidProxyPort(port)) {
        throw new Error("proxy route: port must be an integer in 1-65535");
      }
      if (!Number.isInteger(ttlMs) || ttlMs <= 0) {
        throw new Error("proxy route: ttlMs must be a positive integer number of milliseconds");
      }
      if (typeof conversationId !== "string" || typeof agentName !== "string") {
        throw new Error("proxy route: conversationId / agentName must be strings");
      }
      // project 可省略（历史会话可能没有项目归属）；提供时必须是字符串。
      if (project !== undefined && project !== null && typeof project !== "string") {
        throw new Error("proxy route: project must be a string or null");
      }
      // 明文口令判据：任何调用方传入 password 字段都说明它想存明文，
      // 这里必须炸而不是静默丢弃（丢弃会让调用方误以为凭据已生效）。
      if (input.password !== undefined) {
        throw new Error("proxy route: plaintext password is not accepted; only passwordHash is allowed");
      }
      // Basic 凭据是成对语义：有哈希必有用户名，反之亦然。
      if ((user === undefined) !== (passwordHash === undefined)) {
        throw new Error("proxy route: user and passwordHash must be provided or omitted together");
      }
      if (user !== undefined && (typeof user !== "string" || typeof passwordHash !== "string")) {
        throw new Error("proxy route: user / passwordHash must be strings");
      }

      const createdAt = now();
      const record = Object.freeze({
        token,
        port,
        createdAt,
        expiresAt: createdAt + ttlMs,
        ...(user !== undefined ? { user, passwordHash } : {}),
        conversationId,
        agentName,
        project: project ?? null,
      });
      routes.set(token, record);
      return record;
    },

    /** 按 token 查未过期路由；未知或已过期一律返回 null（不区分原因）。
     *  过期条目顺手清掉，避免死路由占内存。 */
    lookup(token) {
      const route = routes.get(token);
      if (!route) return null;
      if (now() >= route.expiresAt) {
        routes.delete(token);
        return null;
      }
      return route;
    },

    /** token 是否存在且仍有效（票 #610：自定义路径重名判定的入口）。 */
    has(token) {
      return table.lookup(token) !== null;
    },

    /** 按 token 取记录原样（**不判过期**）：释放入口要用它做归属判定——
     *  过期但仍在表里的条目也要能认出「是谁申请的」。 */
    find(token) {
      return routes.get(token) ?? null;
    },

    /** 移除路由并返回被移除的记录；不存在返回 null（幂等）。 */
    release(token) {
      const route = routes.get(token);
      if (!route) return null;
      routes.delete(token);
      return route;
    },

    /** 全部记录的快照（含已过期未清扫的；消费方自行按有效期过滤）。 */
    list() {
      return [...routes.values()];
    },

    /** 表自己的时钟（毫秒）：消费方（工具层）判有效期必须用它，
     *  不能另拿进程时钟——否则与 lookup 的过期口径不一致。 */
    nowMs() {
      return now();
    },

    /** 按会话回收该会话申请的全部路由（票 #610 AC-10 保底回收），返回被回收的记录。 */
    releaseByConversation(conversationId) {
      const removed = [];
      for (const [token, route] of routes) {
        if (route.conversationId === conversationId) {
          routes.delete(token);
          removed.push(route);
        }
      }
      return removed;
    },
  };

  return table;
}