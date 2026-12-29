// 思考等级前端（票 #308，父 spec #306）的回归保护：
//  - AC-1/AC-2：模型能力编辑器只在勾选推理模型时渲染「思考等级」下拉
//    （选项函数对非推理模型返回空数组），选中值写回模型定义并随保存提交；
//  - AC-3：内置来源已启用模型经与 modelLimits 同形的顶层 modelThinkingLevels 表
//    收集 / 回填（provider/modelId 键）；
//  - AC-4：Agent / 助理配置页在「模型」行下方有思考等级下拉，选项含
//    「跟随模型默认（当前：X）」+ off + 该模型支持的其它等级；模型未选时按
//    settings.currentModel 推断；无法确定模型时至少含「跟随模型默认」与 off；
//  - AC-5：两个配置页保存时把 thinkingLevel 随 POST body 提交
//    （「跟随模型默认」= null 清除）。
// 静态断言方式参考 default-model-check.test.mjs：切出纯函数用 new Function
// 搭最小求值环境验证语义，其余用源码切片断言结构与调用位置。
import test from "node:test";
import assert from "node:assert/strict";
import { loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const src = await loadFrontendSource();

// ─── 纯函数求值环境（thinkingLevelEditorOptions / thinkingLevelSupport）────────

const baseConst = src.match(/const THINKING_LEVEL_BASE = \[[^\]]*\];/);
const allConst = src.match(/const THINKING_LEVEL_ALL = \[[^\]]*\];/);
assert.ok(baseConst, "settings.js 应定义 THINKING_LEVEL_BASE");
assert.ok(allConst, "settings.js 应定义 THINKING_LEVEL_ALL");

const factory = new Function(
  [
    baseConst[0],
    allConst[0],
    sliceFunction(src, "thinkingLevelOptionText"),
    sliceFunction(src, "thinkingLevelEditorOptions"),
    sliceFunction(src, "thinkingLevelSupport"),
    "return { thinkingLevelEditorOptions, thinkingLevelSupport };",
  ].join("\n"),
);
const { thinkingLevelEditorOptions, thinkingLevelSupport } = factory();

// 与后端 io.mjs THINKING_LEVELS / pi-ai 基础集同形的前端口径。
const BASE = ["off", "minimal", "low", "medium", "high"];

// 测试用 settings 快照：自建来源（一个推理模型带支持集 + 一个非推理模型）
// + 内置来源（前端看不到能力位）+ 顶层 modelThinkingLevels 表。
const settings = {
  currentModel: { provider: "local-test", modelId: "thinker" },
  sources: [
    {
      id: "local-test",
      builtin: false,
      models: [
        { id: "thinker", reasoning: true, supportedThinkingLevels: ["off", "low", "high"] },
        { id: "plain", reasoning: false },
      ],
    },
    { id: "openai", builtin: true, enabledModels: ["gpt-5"], models: [] },
  ],
  modelThinkingLevels: { "local-test/thinker": "high", "openai/gpt-5": "xhigh" },
};

test("AC-1：非推理模型的思考等级选项为空数组（界面据此不渲染下拉）", () => {
  assert.deepEqual(thinkingLevelEditorOptions({ id: "plain", reasoning: false }), []);
  assert.deepEqual(thinkingLevelEditorOptions(null), []);
});

test("AC-1：推理模型选项 = off + 其它支持等级（优先 supportedThinkingLevels，草稿按基础集）", () => {
  assert.deepEqual(
    thinkingLevelEditorOptions({ id: "thinker", reasoning: true }),
    BASE,
    "无 supportedThinkingLevels（未保存草稿）时应给基础集",
  );
  assert.deepEqual(
    thinkingLevelEditorOptions({ id: "thinker", reasoning: true, supportedThinkingLevels: ["off", "low", "high"] }),
    ["off", "low", "high"],
    "GET /api/settings 带出的支持集应原样作为选项",
  );
});

test("AC-4：自建模型按 models[] 条目推导等级与模型级默认（顶层表优先）", () => {
  const r = thinkingLevelSupport(settings, "local-test/thinker");
  assert.deepEqual(r.levels, ["off", "low", "high"]);
  assert.equal(r.defaultLevel, "high", "「当前：X」应取顶层表值（与后端 modelDefaultThinkingLevel 同序）");
  const entryOnly = thinkingLevelSupport(
    { ...settings, modelThinkingLevels: {} },
    { provider: "local-test", modelId: "thinker" },
  );
  assert.equal(entryOnly.defaultLevel, null, "无顶层表值且条目未设置 → null（解析层落 off）");
});

test("AC-4：非推理模型只有 off；内置来源模型按基础集 + 保留表里的集合外值", () => {
  const plain = thinkingLevelSupport(settings, "local-test/plain");
  assert.deepEqual(plain.levels, ["off"]);
  const builtin = thinkingLevelSupport(settings, "openai/gpt-5");
  assert.deepEqual(builtin.levels, [...BASE, "xhigh"], "表里存了基础集外的值（xhigh）应保留展示");
  assert.equal(builtin.defaultLevel, "xhigh");
});

test("AC-4：无法确定模型时只保证 off（下拉至少含「跟随模型默认」与 off）", () => {
  assert.deepEqual(thinkingLevelSupport(null, "openai/gpt-5"), { levels: ["off"], defaultLevel: null });
  assert.deepEqual(thinkingLevelSupport(settings, ""), { levels: ["off"], defaultLevel: null });
  assert.deepEqual(thinkingLevelSupport(settings, null), { levels: ["off"], defaultLevel: null });
});

// ─── 结构断言（源码切片）─────────────────────────────────────────────────────

test("AC-1/AC-2：模型能力编辑器按选项函数门控渲染，选中值写回模型定义", () => {
  const editor = sliceFunction(src, "modelCapabilityEditor");
  assert.ok(
    editor.includes("thinkingLevelEditorOptions(model)"),
    "编辑器应经 thinkingLevelEditorOptions 决定是否渲染下拉",
  );
  assert.ok(
    editor.includes("if (thinkingOptions.length > 0)"),
    "选项为空（推理关）时不应渲染思考等级下拉",
  );
  assert.ok(
    editor.includes("thinkingSel ? thinkingSel.value : null"),
    "写回补丁应带 thinkingLevel（推理关时清空）",
  );
});

test("AC-2/AC-3：保存来源时 models[] 条目带 thinkingLevel，内置来源经顶层表收集", () => {
  const payloadFn = sliceFunction(src, "sourceFormPayload");
  assert.ok(
    payloadFn.includes("thinkingLevel: m.reasoning && THINKING_LEVEL_ALL.includes(m.thinkingLevel)"),
    "自建模型的默认思考等级应随 models[] 条目提交",
  );
  assert.ok(payloadFn.includes("payload.modelThinkingLevels = thinkingLevels"), "内置来源应经顶层表提交");
  const init = sliceFunction(src, "initModelThinkingLevels");
  assert.ok(
    init.includes("cfgSettings?.modelThinkingLevels?.[`${source.id}/${id}`]"),
    "回填应按 provider/modelId 键读顶层表（与 initModelLimits 同形）",
  );
});

test("AC-4：两个配置页都在「模型」行下方创建思考等级下拉", () => {
  for (const name of ["buildAssistantEditor", "buildAgentEditor"]) {
    const editor = sliceFunction(src, name);
    const modelRow = editor.indexOf('formRow(t("common.model"), modelSelect)');
    const thinking = editor.indexOf("appendThinkingLevelSection(container, {");
    assert.ok(modelRow >= 0, `${name} 应有「模型」行`);
    assert.ok(thinking > modelRow, `${name} 的思考等级下拉应在「模型」行之后创建`);
  }
  const section = sliceFunction(src, "appendThinkingLevelSection");
  assert.ok(section.includes('t("models.followTheModelDefaultCurrentLevel"'), "选项应含「跟随模型默认（当前：X）」（票 #733 走 i18n key）");
  assert.ok(section.includes("settings?.currentModel"), "所选模型未设置时应按 settings.currentModel 推断");
});

test("AC-5：两个配置页保存时把 thinkingLevel 随 POST body 提交（跟随默认 = null）", () => {
  for (const name of ["buildAssistantEditor", "buildAgentEditor"]) {
    const editor = sliceFunction(src, name);
    assert.ok(
      editor.includes("thinkingLevel: thinkingLevelForm ? thinkingLevelForm.value() : null"),
      `${name} 的保存 body 应带 thinkingLevel`,
    );
  }
  const section = sliceFunction(src, "appendThinkingLevelSection");
  assert.ok(
    section.includes("return { value: () => current || null };"),
    "「跟随模型默认」（空值）应提交 null = 清除 / 不设置",
  );
});