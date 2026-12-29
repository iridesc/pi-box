// 票 #114（父 spec #109）：配置表单自动压缩三项 + 上下文占用颜色/按钮判定与压缩配置对齐。
//
// 覆盖（逐条对应 issue 的 AC）：
// - AC-1：Agent / 助理配置表单的压缩字段派生纯函数 deriveCompactionForm：
//         未配置时取默认值 开启 / 90 / 80 / 30（enabled=true，票 #530 后端默认开、#545 前端同步）；已配置的字段原样读回；
//         部分字段（只声明开关）时其余取默认；readCompactionPercent 按 1~99 校验（与后端口径一致）。
//         另加源码级断言：两个编辑器都把 compaction 提交给 /api/agents 或 /api/assistant（保存回环）。
// - AC-2：contextUsageState 的颜色不再硬编码 0.8/0.95：
//         自动压缩开着时 黄 = 后台压缩起点（(window − reserveTokens − backgroundTokens)/window），
//         红 = 过阻塞阈值（(window − reserveTokens)/window）或压缩失败（summary.failure）；
//         自动压缩没开 / 旧会话没有 compaction 字段 → 沿用原有提醒语义 0.8 黄 / 0.95 红。
// - AC-3：阈值取自该会话的压缩配置（summary.compaction，与后端 #111/#112 换算同一份 token 数）：
//         占用 ratio 变化到跨越阈值时 level 随之变化（none → warn → danger）；换一套百分比阈值也变。
// - AC-4：手动「压缩」按钮（票 #710 前叫「压缩上下文」）的「建议」状态（suggest）：
//         压缩失败 → 建议；占用达 warn/danger 阈值 → 建议；自动压缩开着时不再以硬编码 95% 为唯一判据。
//
// 沿用既有 seam（同 active-sessions-modal.test.mjs）：从 web/app.js 源文件按函数名切出真实实现
// （逐字），用 new Function 搭最小求值环境，不引入 DOM。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadFrontendSource } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const _srcDir = dirname(fileURLToPath(import.meta.url));
const APP_JS = join(dirname(_srcDir), "web", "app.js");
const CSS = join(dirname(_srcDir), "web", "style.css");
const source = await loadFrontendSource();
// 票 #726（AC-7）：新增 CSS 断言直接读 style.css。
const css = await readFile(CSS, "utf8");
// 票 #324：conversationContextSummary / contextCompactionOf 已搬到快照模块。
const SNAPSHOT_JS = join(dirname(_srcDir), "src", "box-snapshot.mjs");

/** 从 app.js 源文件里按 `function <name>(` 切出顶层函数的完整源码（花括号配平）。 */
function sliceFunction(name) {
  const anchor = source.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `web/app.js 里找不到函数 ${name}`);
  let i = anchor + `function ${name}`.length;
  let parens = 0;
  for (; i < source.length; i += 1) {
    if (source[i] === "(") parens += 1;
    else if (source[i] === ")") {
      parens -= 1;
      if (parens === 0) break;
    }
  }
  const bodyStart = source.indexOf("{", i);
  assert.ok(bodyStart > 0, `函数 ${name} 没有函数体`);
  let depth = 0;
  for (let j = bodyStart; j < source.length; j += 1) {
    if (source[j] === "{") depth += 1;
    else if (source[j] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(anchor, j + 1);
    }
  }
  throw new Error(`函数 ${name} 的源码没切完（花括号不配平）`);
}

/** 从源文件里切一个顶层 `const NAME = ...;` 声明。 */
function sliceConst(name) {
  const re = new RegExp(`^(?:export )?const ${name} = [^\\n]*?;`, "m");
  const match = re.exec(source);
  assert.ok(match, `web/app.js 里找不到常量 ${name}`);
  return match[0].replace(/^export /, "");
}

// 用真实源码搭最小求值环境（纯函数，不需要 DOM）。
const runtimeSource = `
  ${sliceConst("CONTEXT_LEGACY_WARN_RATIO")}
  ${sliceConst("CONTEXT_LEGACY_DANGER_RATIO")}
  ${sliceFunction("contextUsageState")}
  ${sliceConst("COMPACTION_PERCENT_RANGE")}
  ${sliceConst("COMPACTION_DEFAULTS")}
  ${sliceFunction("deriveCompactionForm")}
  ${sliceFunction("readCompactionPercent")}
  return {
    CONTEXT_LEGACY_WARN_RATIO, CONTEXT_LEGACY_DANGER_RATIO, contextUsageState,
    COMPACTION_PERCENT_RANGE, COMPACTION_DEFAULTS, deriveCompactionForm, readCompactionPercent,
  };
`;
// eslint-disable-next-line no-new-func
const {
  COMPACTION_DEFAULTS, deriveCompactionForm, readCompactionPercent, contextUsageState,
} = new Function(runtimeSource)();

/** 造一份 /api/context 的 summary（字段与后端 conversationContextSummary 一致）。 */
function summary(over = {}) {
  const contextWindow = over.contextWindow ?? 200000;
  const used = over.used ?? 100000;
  return {
    conversationId: "1",
    model: "faux/faux-1",
    messages: 3,
    tokens: { measured: used, estimated: used },
    contextWindow,
    images: { count: 0, bytes: 0, sending: { count: 0, bytes: 0 } },
    compactions: [],
    failure: null,
    compaction: null,
    ...over,
  };
}

// 128000 窗口、阈值 90 / 起点 80 / 保留 30 → 后端换算（#111/#112）：
//   reserveTokens = round(128000 × 0.1) = 12800 → 阻塞阈值 = 128000 − 12800 = 115200（ratio 0.9）
//   backgroundTokens = round(128000 × 0.2) − 12800 = 12800 → 后台起点 = 115200 − 12800 = 102400（ratio 0.8）
const COMPACTION_90_80_30 = { enabled: true, reserveTokens: 12800, backgroundTokens: 12800 };

// ── AC-1：配置表单默认值 90/80/30 与读回 ──────────────────────────────────────

test("AC-1：未配置（{} / undefined）时表单取默认 开启/90/80/30（票 #530/#545）", () => {
  for (const input of [{}, undefined, null]) {
    assert.deepEqual(deriveCompactionForm(input), { enabled: true, threshold: 90, backgroundStart: 80, keepRatio: 30 });
  }
  assert.deepEqual(COMPACTION_DEFAULTS, { enabled: true, threshold: 90, backgroundStart: 80, keepRatio: 30 });
});

test("AC-1：已配置的字段原样读回（保存后重新打开看到相同的值）", () => {
  const saved = { enabled: true, threshold: 85, backgroundStart: 70, keepRatio: 25 };
  assert.deepEqual(deriveCompactionForm(saved), saved);
});

test("AC-1：只声明开关时三个百分比按默认 90/80/30", () => {
  assert.deepEqual(deriveCompactionForm({ enabled: true }), { enabled: true, threshold: 90, backgroundStart: 80, keepRatio: 30 });
});

test("AC-1：百分比输入按 1~99 的整数校验（与后端 COMPACTION_PERCENT_RANGE 同口径）", () => {
  assert.deepEqual(readCompactionPercent("90", "压缩阈值"), { value: 90 });
  assert.deepEqual(readCompactionPercent(" 1 ", "压缩阈值"), { value: 1 });
  assert.deepEqual(readCompactionPercent("99", "压缩阈值"), { value: 99 });
  for (const bad of ["0", "100", "-1", "101", "1.5", "", "abc", "0x10", "1e2", null, undefined]) {
    const result = readCompactionPercent(bad, "压缩阈值");
    assert.ok(result.error, `应拒绝非法输入 ${JSON.stringify(bad)}`);
    assert.match(result.error, /1~99 的整数（百分比）/);
  }
});

test("AC-1（源码断言）：两个配置编辑器都渲染压缩表单并把 compaction 提交给对应接口", () => {
  // 助理编辑器：appendCompactionSection 用 asst.compaction，保存体里有 compaction 字段 → /api/assistant
  const assistantEditor = source.slice(source.indexOf("async function openAssistantEditor("), source.indexOf("async function populateAgentModelSelect("));
  assert.match(assistantEditor, /appendCompactionSection\(container, \{ compaction: asst\.compaction/, "助理编辑器应渲染压缩表单并读回 asst.compaction");
  assert.match(assistantEditor, /compaction: compactionPicked\.compaction/, "助理保存 payload 应带 compaction");

  // Agent 编辑器：appendCompactionSection 用 existing?.compaction，保存体里有 compaction 字段 → /api/agents
  const agentEditor = source.slice(source.indexOf("async function openAgentEditor("), source.indexOf("// ── Skills Tab ──"));
  assert.match(agentEditor, /appendCompactionSection\(container, \{ compaction: existing\?\.compaction/, "Agent 编辑器应渲染压缩表单并读回 existing.compaction");
  assert.match(agentEditor, /compaction: compactionPicked\.compaction/, "Agent 保存 payload 应带 compaction");
});

test("AC-1：压缩表单渲染的四个字段（开关 + 三个百分比）与默认值提示文案", () => {
  const section = source.slice(source.indexOf("function appendCompactionSection("), source.indexOf("async function openAssistantEditor("));
  // 票 #733：字段文案改走 i18n key，zh 字典值仍逐字一致。
  for (const key of ["settings.enableAutoCompaction", "settings.compactionThreshold", "settings.backgroundCompactionStart", "settings.compactionKeepRatio"]) {
    assert.ok(section.includes(`t("${key}")`), `压缩表单应包含字段：${t(key)}`);
  }
  assert.match(section, /field\(t\("settings\.compactionThreshold"\), initial\.threshold, t\("settings\.default90"\)\)/);
  assert.match(section, /field\(t\("settings\.backgroundCompactionStart"\), initial\.backgroundStart, t\("settings\.default80"\)\)/);
  assert.match(section, /field\(t\("settings\.compactionKeepRatio"\), initial\.keepRatio, t\("settings\.default30"\),/);
});

// ── AC-2：颜色不再硬编码 0.8/0.95；未开启自动压缩沿用原有提醒语义 ─────────────

test("AC-2：自动压缩开着 → 黄 = 后台压缩起点（80%），红 = 阻塞阈值（90%）", () => {
  const base = { contextWindow: 128000, compaction: COMPACTION_90_80_30 };
  // 79% → 无颜色
  assert.equal(contextUsageState(summary({ ...base, used: 101120 })).level, "none");
  // 80%（后台起点）→ 黄
  const warn = contextUsageState(summary({ ...base, used: 102400 }));
  assert.equal(warn.level, "warn");
  assert.ok(Math.abs(warn.warnAt - 0.8) < 1e-9);
  assert.ok(Math.abs(warn.dangerAt - 0.9) < 1e-9);
  // 89.9% → 仍黄
  assert.equal(contextUsageState(summary({ ...base, used: 115072 })).level, "warn");
  // 90%（阻塞阈值）→ 红
  assert.equal(contextUsageState(summary({ ...base, used: 115200 })).level, "danger");
});

test("AC-2：压缩失败（summary.failure）→ 红，即使占用很低", () => {
  const state = contextUsageState(summary({
    contextWindow: 128000,
    used: 10000,
    compaction: COMPACTION_90_80_30,
    failure: { taskId: 2, trigger: "manual", error: "模型报错" },
  }));
  assert.equal(state.level, "danger");
  assert.equal(state.suggest, true, "压缩失败时手动压缩按钮应给「建议」样式");
});

test("AC-2：自动压缩没开 / 旧会话没有 compaction 字段 → 沿用原有提醒语义 80% 黄、95% 红", () => {
  const base = { contextWindow: 200000 };
  // 没开（enabled:false）
  assert.equal(contextUsageState(summary({ ...base, used: 159999, compaction: { enabled: false, reserveTokens: null, backgroundTokens: null } })).level, "none");
  assert.equal(contextUsageState(summary({ ...base, used: 160000, compaction: { enabled: false, reserveTokens: null, backgroundTokens: null } })).level, "warn");
  assert.equal(contextUsageState(summary({ ...base, used: 189999, compaction: { enabled: false, reserveTokens: null, backgroundTokens: null } })).level, "warn");
  assert.equal(contextUsageState(summary({ ...base, used: 190000, compaction: { enabled: false, reserveTokens: null, backgroundTokens: null } })).level, "danger");
  // 旧会话：没有 compaction 字段（null）
  assert.equal(contextUsageState(summary({ ...base, used: 160000, compaction: null })).level, "warn");
  assert.equal(contextUsageState(summary({ ...base, used: 190000, compaction: null })).level, "danger");
  // 原有阈值常量保持 0.8 / 0.95（未开启时才用）
  const legacy = contextUsageState(summary({ ...base, used: 100000, compaction: null }));
  assert.equal(legacy.warnAt, 0.8);
  assert.equal(legacy.dangerAt, 0.95);
  assert.equal(legacy.compactionOn, false);
});

// ── AC-3：阈值取自该会话的压缩配置（与后端换算同一份百分比）──────────────────

test("AC-3：占用 ratio 跨越阈值时颜色随之变化（70/60/25 配置 @ 128000）", () => {
  // 后端 #111 换算：reserve = round(128000 × 0.3) = 38400 → 阻塞 89600（70%）
  //               background = round(128000 × 0.4) − 38400 = 51200 − 38400 = 12800 → 起点 76800（60%）
  const compaction = { enabled: true, reserveTokens: 38400, backgroundTokens: 12800 };
  const at = (used) => contextUsageState(summary({ contextWindow: 128000, used, compaction })).level;
  assert.equal(at(76799), "none");
  assert.equal(at(76800), "warn");
  assert.equal(at(89599), "warn");
  assert.equal(at(89600), "danger");
});

test("AC-3：换一套百分比，同一占用比的颜色随之不同（阈值来自会话配置而非硬编码）", () => {
  // 95/90/30 @ 200000 → reserve = 10000 → 阻塞 190000（95%）；background = 20000 − 10000 = 10000 → 起点 180000（90%）
  const loose = { enabled: true, reserveTokens: 10000, backgroundTokens: 10000 };
  // 85% 占用：loose 配置下还没到起点 → none；紧的配置（70/60）下已过阻塞 → danger
  assert.equal(contextUsageState(summary({ contextWindow: 200000, used: 170000, compaction: loose })).level, "none");
  assert.equal(contextUsageState(summary({ contextWindow: 200000, used: 180000, compaction: loose })).level, "warn");
  assert.equal(contextUsageState(summary({ contextWindow: 200000, used: 190000, compaction: loose })).level, "danger");
  const tight = { enabled: true, reserveTokens: 60000, backgroundTokens: 20000 }; // 阻塞 70%、起点 60%
  assert.equal(contextUsageState(summary({ contextWindow: 200000, used: 170000, compaction: tight })).level, "danger");
});

test("AC-3（后端口径）：/api/context 的 compaction 字段来自会话 AgentDoc.compaction（durable 换算后的 token 数）", async () => {
  const harnessSource = await readFile(SNAPSHOT_JS, "utf8");
  assert.match(harnessSource, /compaction: contextCompactionOf\(agent\)/, "conversationContextSummary 应透出该会话的压缩策略");
  assert.match(harnessSource, /function contextCompactionOf\(agent\)[\s\S]*?const compaction = agent\?\.compaction;/, "取 AgentDoc.compaction（不另写百分比常量）");
  // 与 durable thresholdCompaction 同一口径：blocking = window − reserveTokens，background = blocking − backgroundTokens
  assert.match(harnessSource, /reserveTokens = nonNegativeInt\(compaction\?\.reserveTokens\)/);
  assert.match(harnessSource, /backgroundTokens = nonNegativeInt\(compaction\?\.backgroundTokens\)/);
});

// ── AC-4：手动压缩按钮「建议」样式与文案 ──────────────────────────────────────

test("AC-4：自动压缩开着时，不再因为硬编码 95% 才建议 —— 达到后台起点（80%）就给建议样式", () => {
  const compaction = COMPACTION_90_80_30;
  // 占用 82%：旧逻辑（< 95%）不推荐；新逻辑（≥ 起点 80%）给「建议」样式
  const state = contextUsageState(summary({ contextWindow: 128000, used: 104960, compaction }));
  assert.equal(state.suggest, true);
  assert.equal(state.level, "warn");
  // 79%：未到起点，不建议
  assert.equal(contextUsageState(summary({ contextWindow: 128000, used: 101120, compaction })).suggest, false);
});

test("AC-4：未开启自动压缩时，仍按原有 80% / 95% 阈值给颜色与建议（warn 就建议，danger 更建议）", () => {
  const base = { contextWindow: 200000, compaction: null };
  // 原有提醒语义（AC-2）：80% 黄、95% 红。
  assert.equal(contextUsageState(summary({ ...base, used: 100000 })).level, "none");
  assert.equal(contextUsageState(summary({ ...base, used: 100000 })).suggest, false);
  assert.equal(contextUsageState(summary({ ...base, used: 170000 })).level, "warn");
  assert.equal(contextUsageState(summary({ ...base, used: 170000 })).suggest, true, "85%（黄）给建议样式，与颜色联动");
  assert.equal(contextUsageState(summary({ ...base, used: 190000 })).level, "danger");
  assert.equal(contextUsageState(summary({ ...base, used: 190000 })).suggest, true);
});

test("AC-4：压缩失败时按钮给建议样式并显示失败提示文案", () => {
  const failed = summary({
    contextWindow: 128000, used: 10000, compaction: COMPACTION_90_80_30,
    failure: { taskId: 2, trigger: "auto", error: "上下文超限" },
  });
  assert.equal(contextUsageState(failed).suggest, true);
  // 渲染层（源码断言）：失败时按钮 title 写明失败原因
  assert.match(source, /summary\.failure\?\.error\s*\?\s*t\("context\.lastCompactionFailedErrorAManual", \{ error: summary\.failure\.error \}\)/);
});

test("AC-4：渲染层按钮标签 / suggest class / 提示文案依据 contextUsageState", () => {
  const bar = source.slice(source.indexOf("function renderContextBar("), source.indexOf("function pollContextUntilIdle("));
  assert.match(bar, /const state = contextUsageState\(summary\);/, "renderContextBar 应使用 contextUsageState 判定颜色/建议");
  assert.match(bar, /if \(state\.level === "danger"\) wrap\.classList\.add\("danger"\)/, "红/黄类名来自 state.level");
  assert.match(bar, /const nearLimit = state\.suggest;/, "建议状态应取自 state.suggest");
  assert.match(bar, /view-context-compact\$\{nearLimit && !busy \? " suggest" : ""\}/, "建议样式由 state.suggest 决定");
  // 不再出现硬编码 0.95 / 0.8 判定
  assert.doesNotMatch(bar, /ratio >= 0\.95/, "上下文占用条里不应再硬编码 0.95");
  assert.doesNotMatch(bar, /ratio >= 0\.8\b/, "上下文占用条里不应再硬编码 0.8");
});

// ── 票 #710：上下文条精简（AC-3 只留 占比%[上限]）与按钮文案缩短（AC-5）──────

test("#710 AC-3：contextBarPercentText 只输出 占比%[上限] —— 5.7%[1M]", () => {
  const runtimeSource = `
    ${sliceFunction("formatTokens")}
    ${sliceFunction("contextBarPercentText")}
    return { formatTokens, contextBarPercentText };
  `;
  // eslint-disable-next-line no-new-func
  const { formatTokens, contextBarPercentText } = new Function(runtimeSource)();
  assert.equal(formatTokens(1_000_000), "1M");
  // 57k / 1M → 5.7%[1M]（<10% 保留 1 位小数，与占用条原口径一致）
  assert.equal(contextBarPercentText(57_000 / 1_000_000, 1_000_000), "5.7%[1M]");
  assert.equal(contextBarPercentText(0.57, 200_000), "57%[200k]");
  // 退化形状（占比/上限缺失）→ `?` 占位，不渲染出空文本。
  assert.equal(contextBarPercentText(null, 1_000_000), "?[1M]");
  assert.equal(contextBarPercentText(0.5, undefined), "50%[?]");
  assert.equal(contextBarPercentText(null, null), "?[?]");
});

test("#710 AC-3/AC-4/AC-5：占用条不再平铺已用/图片/消息条数；运行态与失败态仍平铺；按钮文案缩短", () => {
  const bar = source.slice(source.indexOf("function renderContextBar("), source.indexOf("function pollContextUntilIdle("));
  assert.match(bar, /parts = \[contextBarPercentText\(ratio, window\)\]/, "静态文本只剩 占比%[上限]");
  assert.doesNotMatch(bar, /messages\} 条消息/, "消息条数不再平铺");
  assert.doesNotMatch(bar, /images\.count/, "图片数量不再平铺");
  assert.doesNotMatch(bar, /formatTokens\(used\)/, "已用量不再平铺");
  assert.match(bar, /t\("view\.compactBusy"\)/, "运行态压缩中文案仍平铺（票 #732 改走 i18n key）");
  assert.match(bar, /t\("context\.partsLastCompactionFailedError"/, "压缩失败原因仍平铺（票 #733 走 i18n key）");
  assert.match(bar, /t\("context\.contextCalculating"\)/, "summary 未到的加载文案保留（票 #733 走 i18n key）");
  assert.match(bar, /text\.onclick = \(\) => openConversationInfoModal\(conv\);/, "点占比文本打开同一个会话信息弹窗（#725 AC-2）");
  assert.match(bar, /busy \? t\("view\.compactBusy"\) : nearLimit \? t\("view\.compactSuggest"\) : t\("view\.compact"\)/, "按钮文案走 i18n（票 #732，zh 字典仍为「压缩」）");
  assert.doesNotMatch(bar, /压缩上下文/, "不再出现旧文案「压缩上下文」");
});

test("#725 AC-1/AC-2：弹窗合并 —— 不再有 openContextDetailModal，上下文块由 contextDetailRows 提供", () => {
  assert.ok(!source.includes("openContextDetailModal"), "独立上下文详情弹窗应已删除");
  // 合并后的弹窗在 views.js：claim/release 同一把 key；上下文块数据走 contextDetailRows（缓存命中不新拉）。
  const modal = source.slice(source.indexOf("function openConversationInfoModal("));
  assert.ok(modal.length > 0, "应能找到 openConversationInfoModal");
  assert.match(modal, /claimModal\(key\)/);
  assert.match(modal, /releaseModal\(key\)/);
  assert.match(modal, /getContextSummary\(convNow\.id\)/, "上下文数据先读缓存");
  assert.match(modal, /contextDetailRows\(summary\)/, "上下文块由 contextDetailRows 渲染");
});

// ── 票 #726：视图头右侧统一为 占比 · 压缩 · 提示词 · 终止 ────────────────────

test("#726 AC-1：右侧组靠右 —— margin-left: auto 只在 .view-context 一处，view-stop / view-prompt-btn 不再单独 auto", () => {
  const headRule = css.match(/^\.view-head \{[^}]*\}/m);
  assert.ok(headRule, "style.css 应有 .view-head 规则");
  assert.ok(!/margin-left:\s*auto/.test(headRule[0]), ".view-head 不应有 margin-left: auto");
  const stopRules = [...css.matchAll(/^\.view-stop[^{]*\{[^}]*\}/gm)].map((m) => m[0]);
  assert.ok(stopRules.length > 0, "style.css 应有 .view-stop 规则");
  for (const rule of stopRules) assert.ok(!/margin-left:\s*auto/.test(rule), `.view-stop 不应再单独 auto：${rule}`);
  const promptRules = [...css.matchAll(/^\.view-prompt-btn[^{]*\{[^}]*\}/gm)].map((m) => m[0]);
  assert.ok(promptRules.length > 0, "style.css 应有 .view-prompt-btn 规则");
  for (const rule of promptRules) assert.ok(!/margin-left:\s*auto/.test(rule), `.view-prompt-btn 不应再单独 auto：${rule}`);
  assert.match(css, /\.view-context \{[^}]*margin-left:\s*auto/, "靠右由 .view-context 承载");
});

test("#726 AC-1：视图头组装顺序 —— 标题 → 占比/压缩 → 提示词 → 终止", () => {
  const head = source.slice(source.indexOf("function renderView("), source.indexOf("function renderView(") + 8000);
  const iTitle = head.indexOf('head.appendChild(titleSpan)');
  const iCtx = head.indexOf("head.appendChild(renderContextBar(conv))");
  const iPrompt = head.indexOf("head.appendChild(createPromptViewButton(conv))");
  const iStop = head.indexOf("head.appendChild(stopBtn)");
  assert.ok(iTitle >= 0 && iCtx > iTitle && iPrompt > iCtx && iStop > iPrompt,
    `head 子元素顺序应为 title → context → prompt → stop，实际 ${[iTitle, iCtx, iPrompt, iStop]}`);
});

test("#726 AC-2/AC-3：三个按钮统一 .view-context-compact 基样式；终止红框、压缩达阈值黄框", () => {
  // 终止按钮不再挂 btn-danger，改用统一基样式 + .view-stop 红框
  // 票 #732：文案改走 i18n t("view.stop")，class 断言不变。
  assert.match(source, /el\("button", "view-context-compact view-stop", t\("view\.stop"\)\)/, "终止按钮 class 应为 view-context-compact view-stop，文案走 t(\"view.stop\")");
  assert.ok(!/btn-danger view-stop/.test(source), "终止按钮不应再挂 btn-danger");
  assert.match(css, /\.view-stop \{[^}]*border-color:\s*#f85149/, ".view-stop 应有红色边框规则");
  assert.match(css, /\.view-stop:hover:not\(:disabled\) \{[^}]*border-color:\s*#ff7b72/, ".view-stop hover 略亮");
  // 压缩按钮基样式与 suggest 黄框沿用既有规则
  assert.match(css, /\.view-context-compact \{[^}]*border: 1px solid #30363d/, ".view-context-compact 基样式保持中性边框");
  assert.match(css, /\.view-context-compact\.suggest \{[^}]*border-color:\s*var\(--warn-fg\)/, "达阈值黄框沿用 --warn-fg");
});

test("#726 AC-4b/AC-5：占比文本沿用 .view-context.warn/.danger 阈值色，未改常亮黄", () => {
  assert.match(css, /\.view-context\.warn \.view-context-text \{[^}]*color:\s*var\(--warn-fg\)/);
  assert.match(css, /\.view-context\.danger \.view-context-text \{[^}]*color:\s*#f85149/);
  assert.match(source, /text\.onclick = \(\) => openConversationInfoModal\(conv\);/, "占比文本点击行为不变");
});

test("#726 AC-6：窄屏规则不回归 —— .view-head 仍 wrap、.view-title 仍可省略", () => {
  // 这两条规则只存在于移动端 @media 块内（桌面 .view-head 不 wrap、.view-title 不省略）。
  assert.match(css, /\.view-head \{[^}]*flex-wrap:\s*wrap/, ".view-head 仍保留窄屏 wrap 规则");
  assert.match(css, /\.view-title \{[^}]*text-overflow:\s*ellipsis/, ".view-title 仍可省略");
});
