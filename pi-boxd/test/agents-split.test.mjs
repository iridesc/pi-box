// agents.mjs 拆分的回归测试（票 #484）：
// 1. 桶文件兼容（AC-2）：拆分前 agents.mjs 的全部 66 个导出名称仍可解析，
//    且没有多出意外泄漏的内部符号（如 agent-compaction 的内部导出）。
// 2. 行为不变抽查（AC-3）：纯函数的输入输出与错误正文与拆分前一致。
// 只断言外部可观察行为；隔离 env 在任何 src import 之前设置。
import test from "node:test";
import assert from "node:assert/strict";
import { createIsolatedTestEnv } from "./helpers/isolated-env.mjs";

createIsolatedTestEnv("pibox-agents-split-");

// 拆分前（0219e78 的 src/agents.mjs）的全部导出名——这份清单就是对外契约。
const CONTRACT_EXPORTS = Object.freeze([
  "validateAgentConfig", "SESSION_MODES", "normalizeSessionMode", "isForcedSessionMode",
  "forcedSessionModeBase", "sessionModeSummary", "normalizeThinkingLevel",
  "modelDefaultThinkingLevel", "resolveThinkingLevel", "parseHeredityField",
  "normalizeHeredity", "DEFAULT_COMPACTION", "COMPACTION_PERCENT_RANGE",
  "normalizeCompactionInput", "normalizeCompaction", "resolveCompactionSettings",
  "contextWindowOfModel", "compactionForModel", "parseAgentDef", "serializeAgentDef",
  "loadAgentDef", "assistantDefaultName", "assistantDisplayName", "ASSISTANT_NAME_MAX_LENGTH",
  "normalizeAssistantName", "assertAssistantNameUnique", "renameAssistant", "listAgentTree",
  "META_ASSISTANT_REQUIRED_TOOLS", "listDirectAgents", "listAgents", "listAgentCatalog",
  "loadRoleAgentDef", "loadActorAgentDef", "loadDirectChildDef",
  "resolveSessionToolsForAgent", "loadAssistant", "assistantInstructions", "validateModelRef",
  "resolveAgentModel", "resolveAgentModelForCreate", "resolveGroupModels", "answerText", "listProjects", "saveAgentFile", "validateAgentCandidate",
  "saveAgentWithRollback", "planAgentDeletion", "deleteAgentSubtree", "deleteAgentFile",
  "saveAssistantFile", "normalizeIcon", "loadProjectIcon", "saveProjectIcon",
  "loadProjectReportsEnabled", "saveProjectReportsEnabled", "setAssistantIcon", "setAgentIcon",
  "setToolCatalog", "setMcpToolsByServer", "setAssistantRequiredTools", "availableToolNames",
  "resolveAgentTools", "resolveAssistantTools", "toolCatalog", "mcpToolEntry", "mcpCatalog",
  "ensureSkillReadTool",
]);

const agents = await import("../src/agents.mjs");

test("AC-2：agents.mjs 桶文件解析出拆分前的全部导出名，无缺失", () => {
  const missing = CONTRACT_EXPORTS.filter((name) => !(name in agents));
  assert.deepEqual(missing, [], `桶文件缺失导出：${missing.join(", ")}`);
});

test("AC-2：桶文件不泄漏内部符号（parseCompactionFields 等不经 agents.mjs 对外）", () => {
  const extra = Object.keys(agents).filter((name) => !CONTRACT_EXPORTS.includes(name));
  assert.deepEqual(extra, [], `桶文件多出导出：${extra.join(", ")}`);
});

test("AC-3：会话模式纯函数行为不变", () => {
  assert.equal(agents.normalizeSessionMode(" new! "), "new!");
  assert.equal(agents.normalizeSessionMode(null), null);
  assert.equal(agents.normalizeSessionMode(undefined), undefined);
  assert.throws(() => agents.normalizeSessionMode("bogus"), /Invalid sessionMode/);
  assert.equal(agents.forcedSessionModeBase("reuse!"), "reuse");
  assert.equal(agents.forcedSessionModeBase("new"), null);
  assert.equal(agents.sessionModeSummary("new!"), "强制新会话");
  assert.equal(agents.sessionModeSummary(undefined), "未指定");
});

test("AC-3：frontmatter 解析/序列化往返不变（含 heredity 与压缩字段）", () => {
  const md = [
    "---",
    "icon: 🚀",
    "model: openai/gpt-4o",
    "tools: [read, bash]",
    "heredity: [\"约定A, 含逗号\", \"约定B\"]",
    "sessionMode: new!",
    "autoCompaction: true",
    "compactionThreshold: 55",
    "---",
    "",
    "正文",
  ].join("\n");
  const def = agents.parseAgentDef(md);
  assert.equal(def.model, "openai/gpt-4o");
  assert.deepEqual(def.tools, ["read", "bash"]);
  assert.deepEqual(def.heredity, ["约定A, 含逗号", "约定B"]);
  assert.equal(def.sessionMode, "new!");
  assert.deepEqual(def.compaction, { enabled: true, threshold: 55 });
  const out = agents.serializeAgentDef(def);
  const reparsed = agents.parseAgentDef(out);
  assert.deepEqual(reparsed, def);
});

test("AC-3：压缩配置的拒绝口径不变（端点 0/100 拒绝、错误正文一致）", () => {
  assert.throws(
    () => agents.normalizeCompactionInput({ threshold: 100 }),
    /compaction\.threshold must be an integer between 1 and 99 \(percent\), got: 100/,
  );
  assert.throws(
    () => agents.normalizeCompactionInput({ bogus: 1 }),
    /compaction has unknown field: bogus/,
  );
  assert.deepEqual(
    agents.resolveCompactionSettings({ enabled: true, threshold: 90, backgroundStart: 80, keepRatio: 30 }, 1000),
    { enabled: true, reserveTokens: 100, keepRecentTokens: 300, backgroundTokens: 100 },
  );
  assert.throws(
    () => agents.resolveCompactionSettings({ enabled: true, threshold: 90 }, 0),
    RangeError,
  );
});

test("AC-3：heredity / 图标 / 模型引用的校验错误正文不变", () => {
  assert.throws(() => agents.normalizeHeredity("x"), /heredity must be an array of short strings/);
  assert.deepEqual(agents.parseHeredityField("[约定A, 约定B]"), ["约定A", "约定B"]);
  assert.throws(() => agents.normalizeIcon("一二三四五六七八九"), /Icon must not exceed 8 characters/);
  assert.equal(agents.normalizeIcon(null), null);
  assert.throws(() => agents.validateModelRef("gpt-4o"), /must be written as provider\/modelId/);
  assert.equal(agents.validateModelRef("openai/gpt-4o"), "openai/gpt-4o");
});