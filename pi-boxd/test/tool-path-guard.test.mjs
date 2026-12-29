// 工具级路径守卫（票 #74）：受保护面访问矩阵 + 豁免名单 + 命令扫描 + 审计留痕。
// 覆盖 AC-1~AC-7：
// - AC-1 业务项目会话读写受保护面一律拒绝，拒绝信息带原因与替代路径（改走平台 API）；
// - AC-2 元项目对数据目录读放行、写拒绝（任何会话都不得直接写受保护面）；
// - AC-3 凭据文件对所有会话（含元项目）默认拒绝读写；
// - AC-4 命令类调用命中受保护路径被拒 + 审计痕迹（会话标识 + 被拒路径）；
// - AC-5 豁免名单平台配置、即时生效、只放宽读不放宽写；
// - AC-6 策略按会话元数据（项目归属）解析，不依赖工作目录；
// - AC-7 绝对/相对/.. 跳转/符号链接/尾斜杠变体同一目标同判。
//
// 运行时隔离：所有路径变量在 import 之前指向 mkdtemp 临时目录（pi-box-runtime-guard 规程），
// 不碰生产数据目录 /home/agent/.pi-boxd，不起服务、不占端口。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-tool-path-guard-"));
const dataDir = join(root, "data");
const workspace = join(root, "workspace");
const projectDir = join(workspace, "demo");
const metaDir = join(root, "meta");

process.env.PI_BOXD_DATA_DIR = dataDir;
process.env.PI_BOX_WORKSPACE = workspace;
process.env.PI_BOX_PROJECTS_DIR = workspace;
process.env.PI_BOX_META_DIR = metaDir;
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json"); // 隔离：#72 教训——全局 MCP 配置会干扰
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_SANDBOX_DIR = join(root, "sandboxes");
process.env.PORT = "0";
await mkdir(dataDir, { recursive: true });
await mkdir(projectDir, { recursive: true });
await mkdir(metaDir, { recursive: true });
await writeFile(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));

// 自检：数据目录必须落在临时目录下，否则直接退出（绝不带着生产路径往下走）。
if (!dataDir.startsWith(tmpdir())) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

// 造一份「平台数据目录」样子的临时目录 + 业务项目文件 + 符号链接。
await writeFile(join(dataDir, "session.sqlite"), "db");
await writeFile(join(dataDir, "prefs.json"), "{}");
await writeFile(join(dataDir, "config.json"), '{"apiKey":"test"}');
await writeFile(join(dataDir, "config.json.bak-v3-20261214"), "old");
await writeFile(join(projectDir, "code.mjs"), "// code");
await symlink(join(dataDir, "prefs.json"), join(projectDir, "link-to-data"));
await symlink(projectDir, join(dataDir, "link-out")); // 数据目录里的软链指向外部：目标不受保护

const {
  classifyGuardPath,
  evaluateToolCall,
  extractCommandTokens,
  guardVerdict,
  isExemptRead,
  loadGuardExemptions,
  recordGuardAudit,
  resolveGuardPath,
  realpathDeep,
  GUARD_AUDIT_FILE,
} = await import("../src/tool-path-guard.mjs");
// 票 #528：豁免名单存 durable 文档 GuardExemptionsDoc（测试用独立内存 Session）。
const { bindTestConfigDocs } = await import("./helpers/config-store.mjs");
const { GuardExemptionsDoc, writeSingletonDoc } = await import("../src/config-docs.mjs");
bindTestConfigDocs();

/** 写豁免名单文档（等价旧「写 guard-exemptions.json」）。 */
const writeExemptions = (exemptions) => writeSingletonDoc(GuardExemptionsDoc, { exemptions });
const { createPathGuardExtension } = await import("../src/path-guard-extension.mjs");
const { ConversationMeta } = await import("../src/conversation-meta.mjs");

const opts = { cwd: projectDir, dataDir };

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

// ── AC-7：路径变体同一目标同判 ──────────────────────────────────────────

test("AC-7 绝对/相对/.. 跳转/尾斜杠/符号链接变体 → 同一真实路径、同一判定", async () => {
  const variants = [
    join(dataDir, "prefs.json"), // 绝对
    join(dataDir, "sub", "..", "prefs.json"), // .. 跳转
    join(dataDir, "prefs.json") + "/", // 尾斜杠（对文件 resolve 后等价）
    join(projectDir, "link-to-data"), // 符号链接 → 数据目录内
    "../../data/prefs.json", // 相对（cwd = 业务项目目录）
    join(projectDir, "..", "..", "data", "prefs.json"), // 多级 ..
  ];
  for (const variant of variants) {
    const info = await classifyGuardPath(variant, opts);
    assert.equal(info.protected, true, `变体应命中受保护面：${variant}`);
    assert.equal(info.kind, "data-dir", `变体分类应为 data-dir：${variant}`);
    assert.equal(info.real, join(dataDir, "prefs.json"));
  }
  // 数据目录本身与不存在的子路径（将被 write 新建）同样命中。
  const dirInfo = await classifyGuardPath(dataDir + "/", opts);
  assert.equal(dirInfo.protected, true);
  assert.equal(dirInfo.kind, "data-dir");
  const missing = await classifyGuardPath(join(dataDir, "branding", "new.png"), opts);
  assert.equal(missing.protected, true);
  // 项目内路径与数据目录里指向外部的软链不受保护。
  assert.equal((await classifyGuardPath(join(projectDir, "code.mjs"), opts)).protected, false);
  assert.equal((await classifyGuardPath(join(dataDir, "link-out", "code.mjs"), opts)).protected, false);
});

test("AC-7 resolveGuardPath 处理 ~、引号、空输入", () => {
  assert.equal(resolveGuardPath("  /a/b/ ", null), "/a/b");
  assert.equal(resolveGuardPath("'~/x'", "/cwd"), join(process.env.HOME ?? "/", "x"));
  assert.equal(resolveGuardPath("rel", "/cwd"), join("/cwd", "rel"));
  assert.equal(resolveGuardPath("", "/cwd"), null);
  assert.equal(resolveGuardPath(null, "/cwd"), null);
});

test("realpathDeep 对不存在的路径回落到词法解析结果", async () => {
  assert.equal(await realpathDeep("/definitely-missing-dir/x/y"), "/definitely-missing-dir/x/y");
});

// ── AC-1 / AC-2 / AC-3：访问矩阵 ────────────────────────────────────────

test("AC-1 业务项目会话读写受保护面一律拒绝，拒绝信息带原因与替代路径", async () => {
  const read = await evaluateToolCall({ tool: "read", args: { path: join(dataDir, "session.sqlite") }, project: "demo", ...opts });
  assert.equal(read.allow, false);
  assert.match(read.block, /platform data directory/); // 可读原因
  assert.match(read.block, /\/api\/state|API/); // 替代路径建议：改走平台 API
  const write = await evaluateToolCall({ tool: "write", args: { path: join(dataDir, "prefs.json"), content: "{}" }, project: "demo", ...opts });
  assert.equal(write.allow, false);
  const edit = await evaluateToolCall({ tool: "edit", args: { path: join(dataDir, "prefs.json") }, project: "demo", ...opts });
  assert.equal(edit.allow, false);
  // 无项目归属（历史会话）按最严格的业务项目处理（AC-6 保守面）。
  const orphan = await evaluateToolCall({ tool: "read", args: { path: join(dataDir, "prefs.json") }, project: null, ...opts });
  assert.equal(orphan.allow, false);
});

test("AC-2 元项目对数据目录读放行（只读语义）、写仍拒绝", async () => {
  const read = await evaluateToolCall({ tool: "read", args: { path: join(dataDir, "prefs.json") }, project: "meta", ...opts });
  assert.equal(read.allow, true);
  const write = await evaluateToolCall({ tool: "write", args: { path: join(dataDir, "prefs.json"), content: "{}" }, project: "meta", ...opts });
  assert.equal(write.allow, false);
  assert.match(write.block, /no conversation may write/);
  // 新文件写入数据目录同样拒绝。
  const fresh = await evaluateToolCall({ tool: "write", args: { path: join(dataDir, "branding", "x.png") }, project: "meta", ...opts });
  assert.equal(fresh.allow, false);
});

test("AC-3 凭据文件对所有会话（含元项目）默认拒绝读写", async () => {
  for (const project of ["demo", "meta", null]) {
    for (const tool of ["read", "write", "edit"]) {
      const verdict = await evaluateToolCall({ tool, args: { path: join(dataDir, "config.json") }, project, ...opts });
      assert.equal(verdict.allow, false, `${project ?? "无归属"} × ${tool} 应拒绝`);
    }
  }
  // 备份文件（同样含 API Key）也是凭据面。
  const backup = await classifyGuardPath(join(dataDir, "config.json.bak-v3-20261214"), opts);
  assert.equal(backup.kind, "credential");
  // 凭据拒绝信息可读且指向管理 API。
  const verdict = await evaluateToolCall({ tool: "read", args: { path: join(dataDir, "config.json") }, project: "meta", ...opts });
  assert.match(verdict.block, /credential file/);
  assert.match(verdict.block, /API/);
  // 非受保护工具名不受影响。
  const other = await evaluateToolCall({ tool: "report_publish", args: { slug: "x" }, project: "demo", ...opts });
  assert.equal(other.allow, true);
});

test("guardVerdict 纯函数矩阵（含 project=null 的保守面）", () => {
  assert.equal(guardVerdict({ project: "demo", kind: "data-dir", op: "read", exempted: false }).allow, false);
  assert.equal(guardVerdict({ project: "demo", kind: "data-dir", op: "read", exempted: true }).allow, true);
  assert.equal(guardVerdict({ project: "meta", kind: "data-dir", op: "read", exempted: false }).allow, true);
  assert.equal(guardVerdict({ project: null, kind: "data-dir", op: "read", exempted: true }).allow, true); // 显式豁免仍生效
  assert.equal(guardVerdict({ project: "meta", kind: "credential", op: "read", exempted: false }).allow, false);
  assert.equal(guardVerdict({ project: "meta", kind: "credential", op: "read", exempted: true }).allow, true);
  assert.equal(guardVerdict({ project: "meta", kind: "data-dir", op: "write", exempted: true }).allow, false); // 写永远拒绝
});

// ── AC-4：命令扫描 + 审计留痕 ────────────────────────────────────────────

test("AC-4 命令类调用命中受保护路径被拒，留审计痕迹（会话标识 + 被拒路径）", async () => {
  const command = `cat ${dataDir}/session.sqlite`;
  const verdict = await evaluateToolCall({ tool: "bash", args: { command }, project: "demo", conversationId: 4201, ...opts });
  assert.equal(verdict.allow, false);
  assert.match(verdict.block, new RegExp(dataDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  // 审计落盘：JSONL，含会话标识与被拒路径。
  const auditText = await readFile(join(dataDir, GUARD_AUDIT_FILE), "utf8");
  const entries = auditText.trim().split("\n").map((line) => JSON.parse(line));
  const entry = entries.at(-1);
  assert.equal(entry.conversationId, 4201);
  assert.equal(entry.project, "demo");
  assert.equal(entry.tool, "bash");
  assert.equal(entry.target, join(dataDir, "session.sqlite"));
  assert.ok(entry.ts);
});

test("AC-4 各种命令形态都命中：重定向 / 引号 / --flag= / 管道段 / ~", async () => {
  const cases = [
    `echo hi >> ${dataDir}/x.log`, // 追加重定向
    `cat "${dataDir}/prefs.json"`, // 引号包裹
    `grep --include=${dataDir}/prefs.json x .`, // flag 取值
    `ls /tmp | cat ${dataDir}/session.sqlite`, // 管道第二段
    `cp ${dataDir}/deep/../prefs.json /tmp/`, // .. 归一化后命中
  ];
  for (const command of cases) {
    const verdict = await evaluateToolCall({ tool: "bash", args: { command }, project: "demo", ...opts });
    assert.equal(verdict.allow, false, `应拒绝：${command}`);
  }
  // 干净命令放行；相对 cwd 的项目内路径放行。
  const clean = await evaluateToolCall({ tool: "bash", args: { command: `ls -la ${projectDir} && node test/x.mjs` }, project: "demo", ...opts });
  assert.equal(clean.allow, true);
});

test("AC-4 元项目命令触碰受保护面同样拒绝（命令按可能写处理）", async () => {
  const verdict = await evaluateToolCall({ tool: "bash", args: { command: `cat ${dataDir}/prefs.json` }, project: "meta", ...opts });
  assert.equal(verdict.allow, false);
  assert.match(verdict.block, /exemption/); // 拒绝信息告知豁免机制
});

test("extractCommandTokens 切分保守且不吞受保护 token", () => {
  const tokens = extractCommandTokens(`bash -c 'cat ${dataDir}/a.txt' 2> ${dataDir}/err.log | tee out.txt --filter=${dataDir}/b.txt`);
  assert.ok(tokens.includes(`${dataDir}/a.txt`));
  assert.ok(tokens.includes(`${dataDir}/err.log`));
  assert.ok(tokens.includes(`${dataDir}/b.txt`));
  assert.ok(!tokens.some((t) => t.startsWith("2>") || t.startsWith("--")));
});

// ── AC-5：豁免名单 ──────────────────────────────────────────────────────

test("AC-5 豁免只放宽读、运行期即时生效；写豁免条目被忽略", async () => {
  const prefs = join(dataDir, "prefs.json");

  // 初始无豁免 → 业务读拒绝。
  assert.equal((await evaluateToolCall({ tool: "read", args: { path: prefs }, project: "demo", ...opts })).allow, false);

  // 写入 read 豁免 → 同一判定立即放行（不重启、无缓存）。
  await writeExemptions([{ project: "demo", path: prefs, ops: ["read"] }]);
  assert.equal((await evaluateToolCall({ tool: "read", args: { path: prefs }, project: "demo", ...opts })).allow, true);

  // 写不放宽：同一豁免下业务写仍拒绝；把 ops 改成只有 write 的条目也被忽略。
  assert.equal((await evaluateToolCall({ tool: "write", args: { path: prefs }, project: "demo", ...opts })).allow, false);
  await writeExemptions([{ project: "demo", path: prefs, ops: ["write"] }]);
  assert.equal((await evaluateToolCall({ tool: "read", args: { path: prefs }, project: "demo", ...opts })).allow, false);

  // 豁免不跨项目。
  await writeExemptions([{ project: "demo", path: prefs, ops: ["read"] }]);
  assert.equal((await evaluateToolCall({ tool: "read", args: { path: prefs }, project: "other", ...opts })).allow, false);

  // 豁免可以覆盖到目录（子路径全放行读），且可以放宽凭据读（元项目）。
  await writeExemptions([
    { project: "demo", path: dataDir, ops: ["read"] },
    { project: "meta", path: join(dataDir, "config.json"), ops: ["read"] },
  ]);
  assert.equal((await evaluateToolCall({ tool: "read", args: { path: join(dataDir, "anything.txt") }, project: "demo", ...opts })).allow, true);
  assert.equal((await evaluateToolCall({ tool: "read", args: { path: join(dataDir, "config.json") }, project: "meta", ...opts })).allow, true);
  // 凭据写即使在凭据读豁免下仍拒绝。
  assert.equal((await evaluateToolCall({ tool: "write", args: { path: join(dataDir, "config.json") }, project: "meta", ...opts })).allow, false);

  // 清空豁免名单 → 立即回到默认拒绝。
  await writeExemptions([]);
  assert.equal((await evaluateToolCall({ tool: "read", args: { path: prefs }, project: "demo", ...opts })).allow, false);
});

test("F-1 回归：read 豁免不适用于命令类——重定向写/rm/cp 在豁免下仍被拒并留审计", async () => {
  const prefs = join(dataDir, "prefs.json");
  // 前提：prefs.json 已有 read 豁免，且 read 工具确实放行（豁免本身生效）。
  await writeExemptions([{ project: "demo", path: prefs, ops: ["read"] }]);
  assert.equal((await evaluateToolCall({ tool: "read", args: { path: prefs }, project: "demo", ...opts })).allow, true);

  // 写形态全部被拒：重定向写、rm、cp 覆盖写、追加重定向——无论业务项目还是元项目。
  const cases = [
    { project: "demo", command: `echo '{"x":1}' > ${prefs}` },
    { project: "demo", command: `echo more >> ${prefs}` },
    { project: "demo", command: `rm -f ${prefs}` },
    { project: "demo", command: `cp /tmp/evil.json ${prefs}` },
    { project: "meta", command: `echo '{"x":1}' > ${prefs}` },
    { project: "meta", command: `rm -f ${prefs}` },
  ];
  for (const { project, command } of cases) {
    const verdict = await evaluateToolCall({ tool: "bash", args: { command }, project, ...opts });
    assert.equal(verdict.allow, false, `豁免下命令仍应被拒：${command}`);
    assert.match(verdict.block, /read exemption only relaxes the read tool/); // 拒绝信息明确豁免不适用于命令
    assert.doesNotMatch(verdict.block, /确需命令行只读访问/); // 不再提供「为命令加豁免」的口子
  }
  // 审计痕迹：每次拒绝都落盘，含被拒路径。
  const entries = (await readFile(join(dataDir, GUARD_AUDIT_FILE), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(entries.length >= cases.length);
  const last = entries.at(-1);
  assert.equal(last.tool, "bash");
  assert.equal(last.project, "meta");
  assert.equal(last.target, prefs);

  // 干净命令（不触碰受保护面）不受影响。
  assert.equal((await evaluateToolCall({ tool: "bash", args: { command: `ls ${projectDir}` }, project: "demo", ...opts })).allow, true);
  await writeExemptions([]);
});

test("AC-5 豁免名单解析容错：非法条目视为无豁免", async () => {
  // 票 #528：名单在 durable 文档里（坏 JSON 文件不复存在）；非法条目过滤语义保持。
  await writeExemptions([null, { project: 1 }, { project: "demo", path: "/x", ops: "read" }, { project: "demo", path: "/x" }]);
  assert.deepEqual(await loadGuardExemptions(), []);
  await writeExemptions([{ project: "demo", path: "/x", ops: ["read", "write"] }]);
  assert.deepEqual(await loadGuardExemptions(), [{ project: "demo", path: "/x", ops: ["read"] }]);
  await writeExemptions([]);
  assert.equal(await isExemptRead({ project: "demo", target: join(dataDir, "prefs.json"), ...opts }), false);
});

// ── AC-6：按会话元数据解析（beforeTool 钩子层） ──────────────────────────

async function hookVerdict({ project, cwd, tool, args, conversationId = 77 }) {
  const extension = createPathGuardExtension();
  const registration = extension.hooks[0];
  assert.equal(registration.task, "pi.tool"); // hook() 把目标任务规整成稳定名字
  const api = {
    conversationId,
    snapshot: async (token, id) => {
      if (token === ConversationMeta) return project === undefined ? undefined : { project };
      if (token.definition?.kind === "pi.agent") return { cwd };
      return undefined;
    },
  };
  return registration.handlers.beforeTool({ name: tool, arguments: args }, api, undefined);
}

test("AC-6 策略按会话项目归属解析：同一工具调用 demo 拒绝、meta 放行、无元数据按业务拒绝", async () => {
  const target = join(dataDir, "prefs.json");
  // cwd 完全在数据目录里也不改变判定（不依赖工作目录猜测）。
  const demo = await hookVerdict({ project: "demo", cwd: dataDir, tool: "read", args: { path: target } });
  assert.ok(demo?.block, "demo 会话读 prefs.json 应被 block");
  assert.match(demo.block, /platform data directory/);
  const meta = await hookVerdict({ project: "meta", cwd: metaDir, tool: "read", args: { path: target } });
  assert.equal(meta, undefined, "meta 会话读 prefs.json 应放行");
  const noMeta = await hookVerdict({ project: undefined, cwd: projectDir, tool: "read", args: { path: target } });
  assert.ok(noMeta?.block, "无元数据会话应拒绝（保守面）");
  // bash 同样走钩子：demo 会话命令里出现受保护路径被拒。
  const bash = await hookVerdict({ project: "demo", cwd: projectDir, tool: "bash", args: { command: `cat ${target}` } });
  assert.ok(bash?.block);
});

test("AC-4 钩子层拒绝也留审计（会话标识来自 api.conversationId）", async () => {
  await rm(join(dataDir, GUARD_AUDIT_FILE), { force: true });
  await hookVerdict({ project: "demo", cwd: projectDir, tool: "write", args: { path: join(dataDir, "prefs.json") }, conversationId: 9001 });
  const entries = (await readFile(join(dataDir, GUARD_AUDIT_FILE), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(entries.at(-1).conversationId, 9001);
  assert.equal(entries.at(-1).project, "demo");
  assert.equal(entries.at(-1).tool, "write");
});

test("recordGuardAudit 追加 JSONL 且目录缺失时自动补建", async () => {
  const dir = join(root, "audit-dir-missing");
  await recordGuardAudit({ ts: "x", conversationId: 1, tool: "bash", target: "/y" }, { dataDir: dir });
  await recordGuardAudit({ ts: "y", conversationId: 2, tool: "bash", target: "/z" }, { dataDir: dir });
  const lines = (await readFile(join(dir, GUARD_AUDIT_FILE), "utf8")).trim().split("\n");
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[1]).conversationId, 2);
});