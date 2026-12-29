// 工具级路径守卫（票 #74 / spec #70 Implementation Decision 3）：
// 文件类与命令类工具在执行前，按「项目归属 × 操作 × 路径」矩阵判定平台数据目录的访问权限。
//
// 为什么要有这一层：提示词层的操作规程（seed/meta/assistant.md 的授权清单）挡不住模型
// 顺手 `rm -rf /home/agent/.pi-boxd`。规则必须下沉到代码：
// - 受保护面 = 平台数据目录（DATA_DIR：session.sqlite、prefs.json…）+ 平台凭据文件
//   （DATA_DIR/config.json*，里面有 provider API Key）；
// - 业务项目会话：读写一律拒绝（AC-1），拒绝信息带原因与替代路径（改走平台 API）；
// - 元项目会话：数据目录读放行（read 工具，只读语义），写仍拒绝——任何会话都不得直接
//   写受保护面（AC-2）；凭据文件对所有会话默认拒绝读写（AC-3）；
// - 命令类调用（bash）出现受保护路径 → 拒绝并留审计痕迹（AC-4）。命令无法区分读/写，
//   一律按「可能写」处理；豁免名单只作用于 read 工具、不适用于命令类调用（AC-5：豁免只
//   放宽读不放宽写——若命令可经 read 豁免放行，重定向写/rm/cp 就能借豁免改写受保护面）。
//   确需只读查看的，改走 read 工具或平台 API。
// - 策略按会话元数据（ConversationMeta.project）解析，不靠工作目录猜测、不靠提示词（AC-6）；
//   无项目归属的历史会话按最严格的业务项目处理。
// - 路径判定对绝对/相对/`..` 跳转/符号链接/尾斜杠等变体一致——先规范化到真实路径再判（AC-7）。
// - 豁免名单是平台配置：<DATA_DIR>/guard-exemptions.json（项目 × 路径 × 操作），每次判定
//   现读文件，运行期变更即时生效；只放宽读、不放宽写；不进任何 agent 提示词（AC-5）。
//
// 与 runtime-guard.mjs（票 #72）的分工：那边管「派生子进程的环境隔离」（断掉继承路径），
// 这边管「工具执行前的显式路径访问判定」。两者互不依赖。
import { appendFile, mkdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { DATA_DIR, META_PROJECT } from "./paths.mjs";
import { GuardExemptionsDoc, snapshotConfigDoc } from "./config-docs.mjs";
/** 审计留痕文件（JSONL，追加写）：每次拒绝记一条，含会话标识与被拒路径（AC-4）。 */
export const GUARD_AUDIT_FILE = "guard-audit.jsonl";

/** 平台凭据文件：DATA_DIR 下的 config.json 及其备份（config.json.bak-*，同样含 API Key）。 */
const CREDENTIAL_NAME = /^config\.json(\.|$)/;

/** 文件类工具 → 操作（AC-1/2/3 的读/写判定入口）。其余工具名一律放行。 */
export const GUARD_FILE_TOOL_OPS = Object.freeze({ read: "read", write: "write", edit: "write" });
/** 命令类工具名：命令串里出现受保护路径即拒绝（AC-4）。 */
export const GUARD_COMMAND_TOOLS = Object.freeze(new Set(["bash", "powershell"]));

// ── 路径规范化（AC-7：同一目标必须同判） ─────────────────────────────────

/**
 * 工具参数里的路径 → 规范化绝对路径（词法层面：展开 ~、相对路径按 cwd 解析、消掉 `.`/`..`/
 * 重复分隔符/尾斜杠）。不做符号链接解析（那是 realpathDeep 的事）。
 * 非字符串或空串返回 null。
 */
export function resolveGuardPath(rawPath, cwd) {
  if (typeof rawPath !== "string") return null;
  let text = rawPath.trim().replace(/^['"]+|['"]+$/g, "");
  if (!text) return null;
  if (text === "~") text = process.env.HOME ?? text;
  else if (text.startsWith("~/")) text = join(process.env.HOME ?? "/", text.slice(2));
  const base = isAbsolute(text) ? text : join(cwd ?? process.cwd(), text);
  return resolve(base);
}

/**
 * 深度 realpath：目标存在就解析到真实路径；不存在（要写的新文件、被引用的将创建路径）就
 * 解析到最深存在的祖先，再把缺失的尾部拼回来。这样「还没建的 /data/x/y」也能被正确判定，
 * 符号链接指向受保护面时同样命中（AC-7）。
 */
export async function realpathDeep(target) {
  try {
    return await realpath(target);
  } catch (error) {
    if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") return resolve(target);
    const parent = dirname(target);
    if (parent === target) return resolve(target);
    return join(await realpathDeep(parent), basename(target));
  }
}

/** 受保护面分类结果：{ protected, kind: "credential"|"data-dir"|null, resolved, real } */
function notProtected(rawPath, resolved) {
  return { protected: false, kind: null, path: rawPath, resolved, real: null };
}

/**
 * 判定一个工具参数路径是否落在受保护面上。
 * - 先规范化（resolveGuardPath），再深度 realpath（符号链接、`..` 变体收敛到同一目标）；
 * - 与真实化的数据目录做前缀比较：目录本身或其任何子路径都算命中；
 * - 命中后再按文件名细分 credential / data-dir（凭据文件单独收紧，AC-3）。
 */
export async function classifyGuardPath(rawPath, { cwd, dataDir = DATA_DIR } = {}) {
  const resolved = resolveGuardPath(rawPath, cwd);
  if (!resolved) return notProtected(rawPath, null);
  const [real, realData] = await Promise.all([realpathDeep(resolved), realpathDeep(dataDir)]);
  const inside = real === realData || real.startsWith(realData + sep);
  if (!inside) return notProtected(rawPath, resolved);
  const kind = CREDENTIAL_NAME.test(basename(real)) || CREDENTIAL_NAME.test(basename(resolved))
    ? "credential"
    : "data-dir";
  return { protected: true, kind, path: rawPath, resolved, real };
}

// ── 命令扫描（AC-4：命令串里出现受保护路径即拒绝） ────────────────────────

/**
 * 从命令串里抽出候选路径 token。刻意不做完整 shell 语法分析（那会带来“分析器自己被骗”
 * 的新风险），只做保守的切分：
 * - 引号字符一律当分隔符丢掉：宁可把带空格的引号路径多切几刀（前缀段仍能命中受保护面、
 *   判定偏严不漏判），也不把 `bash -c '…'` 里的内层命令为一个 token 吞掉；
 * - 按空白与 shell 操作符（| ; & < > ( ) 反引号）切分；
 * - 去掉重定向前缀（`>`、`>>`、`2>`、`<`）与 `--flag=` 的取值部分；
 * - 保留其余含 `/` 的 token 交给 classifyGuardPath 判定（纯命令名/不含 `/` 的参数不可能
 *   通过相对 cwd 命中受保护面，cwd 永远在项目/元项目目录里，不在数据目录里）。
 */
export function extractCommandTokens(command) {
  const tokens = [];
  for (const raw of String(command ?? "").replace(/['"`]/g, " ").split(/[\s|;&<>()]+/)) {
    let token = raw.replace(/^[0-9]*>>?/, "").replace(/^[0-9]*</, "");
    if (!token) continue;
    if (token.startsWith("-")) {
      const eq = token.indexOf("=");
      if (eq < 0) continue; // 纯 flag（-l、--all）不是路径
      token = token.slice(eq + 1);
    }
    if (!token.includes("/")) continue;
    tokens.push(token);
  }
  return tokens;
}

/** 命令串 → 命中的受保护路径列表（token 级判定，AC-7 同一目标同判）。 */
export async function findProtectedCommandPaths(command, { cwd, dataDir = DATA_DIR } = {}) {
  const hits = [];
  for (const token of extractCommandTokens(command)) {
    const info = await classifyGuardPath(token, { cwd, dataDir });
    if (info.protected) hits.push({ token, ...info });
  }
  return hits;
}

// ── 豁免名单（AC-5：平台配置，运行期即时生效，只放宽读） ──────────────────

/**
 * 读豁免名单：durable 文档 GuardExemptionsDoc（原 <DATA_DIR>/guard-exemptions.json，票 #528）。
 * 值形状：{ "exemptions": [ { "project": "demo", "path": "/…/prefs.json", "ops": ["read"] } ] }
 * 每次判定现读（无缓存）→ 运行期变更即时生效。
 * 文档无值/条目非法 → 视为无豁免；但存储不可用（未绑定、Session 已关）是
 * 程序性错误，如实上抛——裸 catch 吞掉它会把故障静默降级成「无豁免」。
 */
export async function loadGuardExemptions() {
  const parsed = await snapshotConfigDoc(GuardExemptionsDoc);
  const list = Array.isArray(parsed?.exemptions) ? parsed.exemptions : [];
  const out = [];
  for (const entry of list) {
    if (!entry || typeof entry.project !== "string" || typeof entry.path !== "string") continue;
    const ops = Array.isArray(entry.ops) ? entry.ops.filter((op) => op === "read") : [];
    if (ops.length === 0) continue;
    out.push({ project: entry.project, path: entry.path, ops });
  }
  return out;
}

/**
 * 某项目对某个真实目标路径是否持有「读」豁免。豁免路径同样走规范化 + realpath，
 * 目标等于豁免路径或落在豁免路径（目录）之下即命中。
 */
export async function isExemptRead({ project, target, cwd } = {}) {
  if (typeof project !== "string" || typeof target !== "string") return false;
  const exemptions = await loadGuardExemptions();
  if (exemptions.length === 0) return false;
  const realTarget = await realpathDeep(target);
  for (const entry of exemptions) {
    if (entry.project !== project) continue;
    const exAbs = resolveGuardPath(entry.path, cwd);
    if (!exAbs) continue;
    const exReal = await realpathDeep(exAbs);
    if (realTarget === exReal || realTarget.startsWith(exReal + sep)) return true;
  }
  return false;
}

// ── 决策（纯函数：项目归属 × 操作 × 受保护面类型） ────────────────────────

const API_SUGGESTION = "Alternative: use the platform APIs for platform information (GET /api/state, conversation detail endpoints), and the admin API for platform config changes (POST /api/settings).";

/** 写受保护面的拒绝信息（AC-2：任何会话都不得直接写受保护面，无豁免）。 */
export function denyWriteMessage(shown, kind) {
  const what = kind === "credential" ? "platform credential files" : "the platform data directory";
  return (
    `[platform path guard] Write refused: ${shown} is inside ${what}.\n` +
    `Reason: no conversation may write ${what} directly — a direct write would double-write the same store/config as the platform process and corrupt data.\n` +
    API_SUGGESTION
  );
}

/** 业务项目会话读数据目录的拒绝信息（AC-1：可读原因 + 替代路径建议）。 */
export function denyBusinessReadMessage(shown) {
  return (
    `[platform path guard] Read refused: ${shown} is inside the platform data directory.\n` +
    `Reason: business-project conversations must not read the platform data directory — it holds conversation data and provider credentials of all projects, shared across projects.\n` +
    API_SUGGESTION
  );
}

/** 凭据文件的拒绝信息（AC-3：对所有会话含元项目默认拒绝）。 */
export function denyCredentialMessage(shown) {
  return (
    `[platform path guard] Refused: ${shown} is a platform credential file (contains provider API keys).\n` +
    `Reason: credential files are denied to every conversation (including the meta-project) and are not in any exemption list.\n` +
    API_SUGGESTION
  );
}

/** 命令类调用命中受保护路径的拒绝信息（AC-4；豁免不适用于命令类，指引不导向豁免名单）。 */
export function denyCommandMessage(hits) {
  const shown = hits.map((hit) => `\n  - ${hit.token} (-> ${hit.real ?? hit.resolved})`).join("");
  return (
    `[platform path guard] Command refused: the command references protected paths:${shown}\n` +
    `Reason: command-style calls cannot distinguish reads from writes; touching the platform data directory / credential files is always refused and has been logged to the audit trail.\n` +
    `Alternative: for read-only access use the read tool (the meta-project data directory may be read directly; business-project / credential files require a platform admin ` +
    `to add a read exemption in the pibox.guard-exemptions doc before read can access them), or use the platform APIs.` +
    `The read exemption only relaxes the read tool and does not apply to command-style calls — commands are always refused even if they reference exempted paths.`
  );
}

/**
 * 矩阵判定（纯函数，不碰文件系统）：
 * - write（write/edit 工具，或命令类无法豁免的命中）→ 一律拒绝；
 * - read + credential → 有 read 豁免才放行（AC-3 默认拒绝）；
 * - read + data-dir：元项目放行（AC-2 只读通道）；业务项目需 read 豁免（AC-1 默认拒绝）。
 * project 为 null（无归属）按业务项目处理（AC-6 的保守面）。
 */
export function guardVerdict({ project, kind, op, exempted }) {
  if (op === "write") return { allow: false, rule: "deny-write" };
  if (kind === "credential") return exempted ? { allow: true } : { allow: false, rule: "deny-credential" };
  if (kind === "data-dir") {
    if (project === META_PROJECT) return { allow: true, rule: "meta-read" };
    return exempted ? { allow: true, rule: "exempt-read" } : { allow: false, rule: "deny-business-read" };
  }
  return { allow: true };
}

// ── 工具调用总入口（供 path-guard-extension 的 beforeTool 钩子调用） ───────

/**
 * 评估一次工具调用。返回 { allow: true } 或
 * { allow: false, block: <给模型看的拒绝文本>, audit: <审计条目> }。
 * 拒绝时同步写审计文件（AC-4）；审计写失败不改变拒绝结论，只打日志。
 */
export async function evaluateToolCall({ tool, args, project, cwd, conversationId = null, dataDir = DATA_DIR }) {
  const argsObj = args && typeof args === "object" ? args : {};

  if (GUARD_COMMAND_TOOLS.has(tool)) {
    const hits = await findProtectedCommandPaths(argsObj.command, { cwd, dataDir });
    if (hits.length === 0) return { allow: true };
    // 命令按「可能写」处理：命中受保护路径一律拒绝，不查豁免名单（F-1/AC-5：豁免只作用于
    // read 工具——若命令可经 read 豁免放行，重定向写/rm/cp 就能借只读豁免改写受保护面）。
    return await deny({
      conversationId,
      project,
      tool,
      target: hits.map((hit) => hit.real ?? hit.resolved).join(","),
      targets: hits.map((hit) => ({ token: hit.token, resolved: hit.resolved, real: hit.real, kind: hit.kind })),
      kind: hits[0].kind,
      block: denyCommandMessage(hits),
      dataDir,
    });
  }

  const op = GUARD_FILE_TOOL_OPS[tool];
  if (!op) return { allow: true };
  const info = await classifyGuardPath(argsObj.path, { cwd, dataDir });
  if (!info.protected) return { allow: true };

  const exempted =
    op === "read" ? await isExemptRead({ project, target: info.real, cwd }) : false;
  const verdict = guardVerdict({ project, kind: info.kind, op, exempted });
  if (verdict.allow) return { allow: true };

  const shown = info.real ?? info.resolved;
  const block =
    verdict.rule === "deny-write"
      ? denyWriteMessage(shown, info.kind)
      : verdict.rule === "deny-credential"
        ? denyCredentialMessage(shown)
        : denyBusinessReadMessage(shown);
  return await deny({
    conversationId,
    project,
    tool,
    target: shown,
    kind: info.kind,
    rule: verdict.rule,
    block,
    dataDir,
  });
}

/** 拒绝的统一出口：先落审计（失败只记日志），再返回拒绝结论。 */
async function deny({ conversationId, project, tool, target, targets, kind, rule, block, dataDir }) {
  const entry = {
    ts: new Date().toISOString(),
    conversationId,
    project: project ?? null,
    tool,
    target,
    ...(targets ? { targets } : {}),
    kind,
    ...(rule ? { rule } : {}),
  };
  try {
    await recordGuardAudit(entry, { dataDir });
  } catch (error) {
    console.error(`[path-guard] 审计写入失败（拒绝结论不受影响）：${error?.message ?? error}`);
  }
  return { allow: false, block, audit: entry };
}

/** 追加一条审计（JSONL）。目录不存在时补建一次再试。 */
export async function recordGuardAudit(entry, { dataDir = DATA_DIR } = {}) {
  const file = join(dataDir, GUARD_AUDIT_FILE);
  const line = `${JSON.stringify(entry)}\n`;
  try {
    await appendFile(file, line, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    await mkdir(dataDir, { recursive: true });
    await appendFile(file, line, "utf8");
  }
}