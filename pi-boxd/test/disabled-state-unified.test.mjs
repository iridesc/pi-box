// 票 #567：禁用态收敛为全站唯一一套（token 化 + 删补丁 + 内联 cursor 清理）。
//
// 覆盖（逐条对应 issue 的 AC）：
// - AC-1：:root 定义两个禁用 token（透明度、前景色）。
// - AC-2：禁用态只有 :disabled 一个入口；各处补丁规则已删。
// - AC-3：tree.js 不再有内联 cursor: not-allowed。
// - AC-4：已知禁用点带 title 说明原因（覆盖 6 处：树内锁定 Agent、
//         会话忙碌/删除在途 🗑、工具锁定/不可用项、MCP 被禁用选项、
//         新建会话按钮、新建项目按钮）。
// - AC-5：所有 :disabled 规则内的声明只用 token / not-allowed，无写死数值。
//
// 做法与既有源码断言测试一致：直接读 web/ 源文件做静态核对，不起服务。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const WEB_DIR = join(dirname(dirname(fileURLToPath(import.meta.url))), "web");
const css = await readFile(join(WEB_DIR, "style.css"), "utf8");
const treeSrc = await readFile(join(WEB_DIR, "js", "tree.js"), "utf8");
const sessionListSrc = await readFile(join(WEB_DIR, "js", "session-list.js"), "utf8");
const settingsSrc = await readFile(join(WEB_DIR, "js", "settings.js"), "utf8");
const mcpPickerSrc = await readFile(join(WEB_DIR, "js", "mcp-picker.js"), "utf8");
// 票 #567 返工（F-1/F-2/F-3）：新建会话 / 新建项目 / 报告导航的禁用原因 title。
const htmlSrc = await readFile(join(WEB_DIR, "index.html"), "utf8");
const appSrc = await readFile(join(WEB_DIR, "app.js"), "utf8");
const appWiringSrc = await readFile(join(WEB_DIR, "js", "app-wiring.js"), "utf8");
const reportsSrc = await readFile(join(WEB_DIR, "js", "reports.js"), "utf8");
const renderPipelineSrc = await readFile(join(WEB_DIR, "js", "render-pipeline.js"), "utf8");
// 与 render-pipeline.js / index.html 一致的用途文案，供 F-2 断言复用。
const NEW_PROJECT_TITLE_DEFAULT_KEY = "render.newProjectCreatesTheDirectoryProject";
// 注释里也会提到 :disabled / 补丁名，源码断言前先把注释剥掉，只看真规则。
const cssRules = css.replace(/\/\*[\s\S]*?\*\//g, "");

test("AC-1：:root 定义禁用态两个 token（透明度 + 前景色）", () => {
  const root = css.match(/:root \{[^}]*\}/s);
  assert.ok(root, "style.css 应有 :root 块");
  assert.match(root[0], /--disabled-opacity:\s*[\d.]+/, ":root 应定义 --disabled-opacity");
  assert.match(root[0], /--disabled-fg:\s*#[0-9a-fA-F]+/, ":root 应定义 --disabled-fg");
});

test("AC-2：禁用态只有 :disabled 一个入口，补丁规则已删", () => {
  const gone = [
    "session-delete-disabled",
    "agent-option-disabled",
    ".btn-danger:disabled",
    ".panel-head button:disabled",
    ".view-input button:disabled",
    ".tree-settings:disabled",
    ".view-context-compact:disabled",
    ".steer-item-abort:disabled",
    ".conversation-older-btn:disabled",
    ".rp-navrow button:disabled",
  ];
  for (const needle of gone) {
    assert.ok(!cssRules.includes(needle), `style.css 不应再含补丁 ${needle}`);
  }
  assert.match(
    cssRules,
    /button:disabled, input:disabled, select:disabled \{[^}]*cursor: not-allowed;[^}]*\}/s,
    "全局 :disabled 规则应存在且 cursor 统一 not-allowed",
  );
});

test("AC-5：所有 :disabled 规则的声明只用 token / not-allowed，无写死数值", () => {
  const allowed = new Set([
    "opacity: var(--disabled-opacity)",
    "color: var(--disabled-fg)",
    "cursor: not-allowed",
  ]);
  let checked = 0;
  for (const [, selector, body] of cssRules.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    // :not(:disabled) 是 hover/显现规则的排除项，不是禁用态样式，跳过。
    if (!selector.replace(/:not\(:disabled\)/g, "").includes(":disabled")) continue;
    checked += 1;
    for (const decl of body.split(";").map((d) => d.trim()).filter(Boolean)) {
      assert.ok(allowed.has(decl), `禁用规则 ${selector.trim()} 含非 token 声明：${decl}`);
    }
  }
  assert.ok(checked >= 1, "应至少匹配到一条 :disabled 规则");
});

test("AC-3：tree.js 不再有内联 cursor: not-allowed", () => {
  // 注释里会提到 not-allowed，只断言真代码。
  const treeCode = treeSrc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.ok(!treeCode.includes("not-allowed"), "tree.js 不应再内联 cursor: not-allowed");
  assert.ok(!/style\.cursor\s*=/.test(treeCode.replace(/hint\.style\.cursor = "pointer";/, "")),
    "除 hint 的 pointer 外不应再有其它内联 cursor");
});

test("AC-4 禁用点 1/6：树内锁定 Agent 的 🔒 带 title 说明原因", () => {
  assert.match(treeSrc, /agentSettings\.title = a\.locked\s*\?/, "Agent 行 ⚙/🔒 的 title 应按 locked 分支赋值");
  assert.ok(treeSrc.includes('t("tree.theAgentIsLockedLockedTrue")') && t("tree.theAgentIsLockedLockedTrue").includes("不可删除"), "锁定项 title 应解释不可删除及原因（票 #733 走 i18n key）");
});

test("AC-4 禁用点 2/6：会话忙碌 / 删除在途的 🗑 title 解释原因，且不叠禁用 class", () => {
  assert.ok(sessionListSrc.includes('t("sessions.stopTheConversationFirst")') && t("sessions.stopTheConversationFirst").includes("先终止会话"), "忙碌时 title 应说明先终止会话（票 #733 走 i18n key）");
  assert.ok(sessionListSrc.includes('t("common.deleting")') && t("common.deleting") === "删除中…", "删除在途时 title 应说明删除中（票 #733 走 i18n key）");
  assert.ok(!sessionListSrc.includes("session-delete-disabled"), "不应再叠 session-delete-disabled class");
});

test("AC-4 禁用点 3/6：工具锁定 / 不可用项带 title（settings.js）", () => {
  assert.ok(settingsSrc.includes('t("settings.requiredByThePlatformCannotBe")') && t("settings.requiredByThePlatformCannotBe") === "平台必需项，不可取消勾选", "锁定工具应有解释 title（票 #733 走 i18n key）");
  assert.ok(settingsSrc.includes('t("settings.notAvailableForTheCurrentRole")') && t("settings.notAvailableForTheCurrentRole") === "当前角色不可用", "不可用工具应有解释 title（票 #733 走 i18n key）");
  assert.ok(settingsSrc.includes('t("settings.notAvailableUnderTheCurrentConfiguration")') && t("settings.notAvailableUnderTheCurrentConfiguration") === "当前配置下不可选", "条件锁选项应有兜底 title（票 #733 走 i18n key）");
  assert.ok(!settingsSrc.includes("agent-option-disabled"), "不应再叠 agent-option-disabled class");
});

test("AC-4 禁用点 4/6：被禁用的 MCP 选项带 title（mcp-picker.js）", () => {
  assert.ok(mcpPickerSrc.includes('t("mcptools.thisServerIsDisabledAndCannot")') && t("mcptools.thisServerIsDisabledAndCannot") === "该服务已停用，不可选", "已停用 server 应有解释 title（票 #733 走 i18n key）");
  assert.ok(mcpPickerSrc.includes('t("mcptools.serviceNotConnected")') && t("mcptools.serviceNotConnected") === "服务未连接", "未连接 server 的子项 title 应带原因（票 #733 走 i18n key）");
});

// ── 票 #567 返工（round 1 findings F-1/F-2/F-3）：禁用点 title 补齐 ──

test("AC-4 禁用点 5/6（F-1）：#new-conversation 禁用态全程带原因 title", () => {
  // 静态初始态（JS 执行前）就带 title。
  assert.match(htmlSrc, /id="new-conversation"[^>]*\bdisabled\b[^>]*title="请先选择助理或 Agent"/,
    "index.html 的新建会话按钮初始 disabled 时应带 title 说明原因");
  // 禁用/启用切换收敛到唯一入口 syncNewConversationButton，禁用分支都有原因文案。
  assert.match(appSrc, /export function syncNewConversationButton\(\)/, "app.js 应有唯一的禁用态+title 入口");
  // 票 #708：嵌套 Agent 不再禁用新建会话，禁用态只剩「未选中角色」。
  assert.ok(!appSrc.includes("嵌套 Agent 不能直接新建会话"), "嵌套 Agent 不应再被禁用新建会话");
  assert.match(appSrc, /createButton\.disabled = !actor;/, "新建会话禁用态应只取决于是否选中角色");
  // app-wiring 不再自行写 disabled，恢复时也走同一入口（title 不丢）。
  assert.ok(!/button\.disabled = !actorFromSelection\(\)/.test(appWiringSrc),
    "app-wiring 不应再绕过入口自写 disabled");
  assert.ok(appWiringSrc.includes("syncNewConversationButton()"), "app-wiring 恢复时应调用同一入口");
  assert.ok(appWiringSrc.includes('t("wiring.creatingConversation")') && t("wiring.creatingConversation") === "正在创建会话…", "创建中禁用态应有原因 title（票 #733 走 i18n key）");
  // 报告模式禁用也带原因 title（退出时同样走入口恢复）。
  assert.ok(reportsSrc.includes('t("reports.cannotCreateConversationsInReportMode")') && t("reports.cannotCreateConversationsInReportMode") === "报告模式下不能新建会话", "报告模式禁用应有原因 title（票 #733 走 i18n key）");
  assert.ok(/createButton\.hidden = false;\s*syncNewConversationButton\(\)/.test(reportsSrc),
    "退出报告模式应走同一入口恢复 disabled + title");
});

test("AC-4 禁用点 6/6（F-2）：#new-project 因未配 Key 禁用时 title 解释原因", () => {
  assert.ok(renderPipelineSrc.includes("NEW_PROJECT_DISABLED_TITLE_KEY") && t("render.noModelKeyConfiguredYetCannot") === "尚未配置模型 Key，无法新建项目",
    "禁用时 title 应解释禁用原因（票 #733 走 i18n key）");
  assert.ok(/newProjectButton\.title = noKey \?/.test(renderPipelineSrc),
    "renderStatus 应按 noKey 切换 title");
  assert.ok(renderPipelineSrc.includes(NEW_PROJECT_TITLE_DEFAULT_KEY) && t(NEW_PROJECT_TITLE_DEFAULT_KEY).includes("新建项目"), "启用时 title 应恢复用途文案（票 #733 走 i18n key）");
});

test("AC-4（F-3，非阻塞顺手修）：报告导航禁用按钮带 title", () => {
  assert.ok(reportsSrc.includes('t("reports.noNewerReports")') && reportsSrc.includes('t("reports.noEarlierRecords")')
    && t("reports.noNewerReports") === "没有更新的报告了" && t("reports.noEarlierRecords") === "没有更早的记录了",
    "rp-navrow 禁用时 title 应说明没有更多记录（票 #733 走 i18n key）");
});