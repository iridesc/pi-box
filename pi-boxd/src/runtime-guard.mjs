// 派生子进程的环境隔离（票 #72 / spec #70 Implementation Decision 4）。
//
// 2026-12-17 事故：一个验证脚本继承了容器里的数据目录变量，嵌套启动的 pi-boxd 打开了生产
// 会话库，第二进程并发写同一个 SQLite 把 delta 链写坏、全站不可用。这里的做法是把继承路径
// 断掉：平台派生的每一个子进程（agent 的 shell、定时任务命令段）都拿到一份改写过的环境，
// 平台数据目录相关变量指向一次性沙箱，平台内部令牌类变量被摘掉。
//
// 设计要点：
// - **同一份变量清单**（SANDBOX_PATH_VARS / SANDBOX_SCRUBBED_VARS）是唯一事实源：agent 的
//   shell（harness.mjs 的 NodeExecutionEnv）与定时任务命令段（exec.mjs 的 runCommand）都只调
//   本模块的 sandboxEnv()，不允许两处各写一份。
// - sandboxEnv() 返回**新的完整 env 对象**，绝不改 process.env：平台自身进程环境保持不变，
//   仍然读写真实数据目录（AC-2）。
// - 沙箱是**一次性**的：按作用域（一次会话 / 一次定时任务运行）建一个目录，用完即删；
//   删除失败不抛出（清理不能阻塞主流程）；数量与容量超限时按最旧淘汰（AC-4）。
// - 本模块不做工具层的显式路径访问判定（那是另一票的事），也不做数据目录独占锁。
import { mkdir, open, readdir, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { SANDBOX_ROOT } from "./paths.mjs";

/**
 * 平台数据目录相关变量 → 沙箱目录里的对应子路径（相对沙箱根）。
 *
 * 这些变量决定了「一个新起的 pi-boxd 实例把状态写在哪」：数据目录（会话库 + 平台配置，含
 * provider 凭据）、工作区/项目根、元项目目录、MCP 配置、skill 库。子进程里全部改写为沙箱内
 * 路径，于是嵌套启动的实例无论走环境变量还是走缺省回落，都落在沙箱里。
 */
export const SANDBOX_PATH_VARS = Object.freeze({
  PI_BOXD_DATA_DIR: "data",
  PI_BOX_WORKSPACE: "workspace",
  PI_BOX_PROJECTS_DIR: "workspace",
  PI_BOX_META_DIR: "meta",
  PI_BOX_MCP_CONFIG: "mcp.json",
  PI_BOX_USER_SKILLS_DIR: "skills-user",
  PI_BOX_BUILTIN_SKILLS_DIR: "skills-builtin",
});

/**
 * 不该出现在子进程环境里的变量：不出现在子进程 env 里（从子进程 env 里摘掉，不是置空）。
 *
 * 两类：
 * - 平台级 HTTP Basic Auth 凭据——子进程没有理由拿到它；
 * - `PI_BOXD_WEB_DIR`（票 #292）：平台注入的**生产前端目录**。子进程（agent shell 里
 *   起的 dev-sandbox 隔离实例、嵌套 pi-boxd）若继承它，静态资源会直出生产旧前端，
 *   与仓库代码不一致。不能改写到沙箱子目录——沙箱里不会预置前端文件，改写反而让
 *   实例服务一个空目录；摘除后 paths.mjs 自然回落到仓库自带的 `pi-boxd/web/`，
 *   这正是隔离实例期望的行为。
 */
export const SANDBOX_SCRUBBED_VARS = Object.freeze([
  "PI_BOX_AUTH_USERNAME",
  "PI_BOX_AUTH_PASSWORD",
  "PI_BOXD_WEB_DIR",
]);

/** 沙箱数量上限（超限按最旧淘汰）。 */
export const DEFAULT_SANDBOX_MAX_COUNT = 50;
/** 沙箱总容量上限（字节，超限按最旧淘汰）。 */
export const DEFAULT_SANDBOX_MAX_BYTES = 512 * 1024 * 1024;

/** 环境变量覆盖（测试与部署可按需调）：非法值回落到默认值。 */
function positiveIntEnv(name, fallback) {
  const value = Number(process.env[name] ?? "");
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

export function sandboxLimits() {
  return {
    maxCount: positiveIntEnv("PI_BOX_SANDBOX_MAX_COUNT", DEFAULT_SANDBOX_MAX_COUNT),
    maxBytes: positiveIntEnv("PI_BOX_SANDBOX_MAX_BYTES", DEFAULT_SANDBOX_MAX_BYTES),
    root: SANDBOX_ROOT,
  };
}

/** 把作用域键（会话 id / 定时任务运行）规整成安全的目录名：只留 [A-Za-z0-9._-]，其余换成 `-`。 */
export function sandboxScopeKey(scope) {
  const raw = String(scope ?? "").trim();
  const safe = raw.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  // 空作用域 / 全部被替换掉时给一个确定的兜底（真实调用点总会带会话 id 或运行标识）。
  return safe.length > 0 ? safe.slice(0, 120) : "default";
}

/** 作用域 → 沙箱目录（纯函数，不建目录）。 */
export function sandboxDirFor(scope, { root = SANDBOX_ROOT } = {}) {
  return join(root, sandboxScopeKey(scope));
}

/**
 * 把沙箱目录翻译成子进程的完整 env。
 *
 * - 以 `base`（缺省 process.env）为底，**复制**一份后改写，不改原对象（AC-2）；
 * - SANDBOX_PATH_VARS 里的每个变量都指向沙箱内的对应路径（AC-1）；
 * - SANDBOX_SCRUBBED_VARS 里的变量设为 `undefined`——child_process.spawn 会把它从子进程
 *   环境里去掉（不是空串，是根本没有这个变量，AC-1）。
 */
export function sandboxEnv(sandboxDir, base = process.env) {
  const env = { ...base };
  for (const [name, relative] of Object.entries(SANDBOX_PATH_VARS)) {
    env[name] = join(sandboxDir, relative);
  }
  for (const name of SANDBOX_SCRUBBED_VARS) env[name] = undefined;
  return env;
}

/** 沙箱里要预先建好的目录（含 mcp.json 的父目录＝沙箱根本身）。 */
const SANDBOX_DIRS = Object.freeze(["data", "workspace", "meta", "skills-user", "skills-builtin"]);

/** 已建好的沙箱（目录 → true），同一个作用域重复取用不重复建目录。 */
const active = new Map();

/**
 * 确保某个作用域的沙箱存在，返回其目录。
 *
 * 幂等：同一作用域在进程内只建一次（agent 的 shell 每次工具调用都会取 env，不能每次都新建目录）。
 * 建目录失败会抛出——调用方决定怎么降级（见 harness.mjs / extension.mjs：降级到
 * 「路径仍在沙箱根下、但目录可能不存在」，绝不回落去继承平台数据目录）。
 */
export async function ensureSandbox(scope, { root = SANDBOX_ROOT } = {}) {
  const dir = sandboxDirFor(scope, { root });
  if (active.get(dir)) {
    // 已经在用：把 mtime 推到现在，让「按最旧淘汰」近似成「按最久未用淘汰」。
    const now = new Date();
    utimes(dir, now, now).catch(() => {
      // 判据：utimes 失败（竞态删除/文件系统不支持）只影响淘汰顺序近似，不影响沙箱可用。
    });
    return dir;
  }
  await mkdir(dir, { recursive: true });
  for (const sub of SANDBOX_DIRS) await mkdir(join(dir, sub), { recursive: true });
  // mcp.json 指向沙箱里一个空配置：嵌套实例不会去读平台的 MCP 配置。
  const mcpPath = join(dir, SANDBOX_PATH_VARS.PI_BOX_MCP_CONFIG);
  const handle = await open(mcpPath, "a");
  await handle.close();
  active.set(dir, true);
  await enforceSandboxLimits({ root }).catch(() => {
    // 判据：限额收敛失败不阻断本次沙箱创建（内部已逐项吞错），下次创建再收敛。
  });
  return dir;
}

/**
 * 清理某个作用域的沙箱（会话或任务结束）。**永不抛出**：清理失败不能阻塞主流程。
 * 返回 true 表示目录确已不存在 / 已删掉。
 */
export async function releaseSandbox(scope, { root = SANDBOX_ROOT } = {}) {
  const dir = sandboxDirFor(scope, { root });
  active.delete(dir);
  try {
    await rm(dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/** 清理全部沙箱（pi-boxd 退出时兜底；同样不抛出）。 */
export async function releaseAllSandboxes({ root = SANDBOX_ROOT } = {}) {
  active.clear();
  try {
    await rm(root, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/** 会话沙箱的作用域（与 harness.mjs 的 env 工厂同一口径）。 */
export function conversationSandboxScope(conversationId) {
  return `conv-${conversationId}`;
}

/**
 * 会话被删除后释放它们的沙箱（项目销毁 / 孤儿清理 / 过期会话清理）。
 * 即发即忘：不等结果、不抛出，清理失败不能阻塞删除主流程。
 */
export function releaseConversationSandboxes(conversationIds, { root = SANDBOX_ROOT } = {}) {
  for (const id of conversationIds ?? []) {
    const dir = sandboxDirFor(conversationSandboxScope(id), { root });
    active.delete(dir);
    rm(dir, { recursive: true, force: true }).catch(() => {
      // 判据：即发即忘清理——rm 失败（目录被占用/竞态）不能阻塞删除主流程。
    });
  }
}

/** 沙箱目录 → 递归大小（字节）。读不到的分项按 0 计，不抛。 */
async function dirBytes(dir) {
  let total = 0;
  let items;
  try {
    items = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const item of items) {
    const full = join(dir, item.name);
    try {
      if (item.isDirectory()) total += await dirBytes(full);
      else if (item.isFile()) total += (await stat(full)).size;
    } catch {
      // 判据：枚举与 stat 之间目录被并发删除/读不到 → 该分项按 0 计，不抛。
    }
  }
  return total;
}

/** 列出现存沙箱：按最近修改时间从旧到新（超限时从最旧的开始淘汰）。 */
export async function listSandboxes({ root = SANDBOX_ROOT } = {}) {
  let items;
  try {
    items = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const item of items) {
    if (!item.isDirectory()) continue;
    const dir = join(root, item.name);
    let mtimeMs = 0;
    try {
      mtimeMs = (await stat(dir)).mtimeMs;
    } catch {
      continue;
    }
    out.push({ scope: item.name, dir, mtimeMs, bytes: await dirBytes(dir) });
  }
  out.sort((a, b) => a.mtimeMs - b.mtimeMs);
  return out;
}

/**
 * 沙箱数量与容量上限：超限时按最旧淘汰，直到回到上限内（AC-4）。
 *
 * 只淘汰「最旧」的若干目录；刚建好的那个（最新）不会被自己淘汰掉——上限本身不小于 1 时，
 * 最新的一直排最后。
 */
export async function enforceSandboxLimits({ root = SANDBOX_ROOT } = {}) {
  const { maxCount, maxBytes } = sandboxLimits();
  const sandboxes = await listSandboxes({ root });
  let count = sandboxes.length;
  let bytes = sandboxes.reduce((sum, item) => sum + item.bytes, 0);
  const evicted = [];
  for (const item of sandboxes) {
    if (count <= maxCount && bytes <= maxBytes) break;
    active.delete(item.dir);
    try {
      await rm(item.dir, { recursive: true, force: true });
      evicted.push(item.scope);
    } catch {
      // 判据：淘汰失败（目录被占用/权限）→ 不阻塞主流程，下次 enforce 再试。
    }
    count -= 1;
    bytes -= item.bytes;
  }
  return { evicted, count, bytes };
}

/** 诊断用：沙箱数量与体量（给后续运维视图 / 测试断言用）。 */
export async function sandboxUsage({ root = SANDBOX_ROOT } = {}) {
  const sandboxes = await listSandboxes({ root });
  return { count: sandboxes.length, bytes: sandboxes.reduce((sum, item) => sum + item.bytes, 0) };
}
