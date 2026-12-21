// 提供商术语守卫（#268）：设置弹窗的 provider 用户可见文案统一为「提供商」，
// 不再出现「来源」；代码标识符（source / cfgSource*）不受影响。静态断言兜底，
// 真实路径由 tester 复核。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadFrontendSource } from "./frontend-source.mjs";

const WEB_DIR = join(dirname(dirname(fileURLToPath(import.meta.url))), "web");
const indexHtml = await readFile(join(WEB_DIR, "index.html"), "utf8");
const appJs = await loadFrontendSource();

test("AC-1：设置弹窗（index.html）不再出现「来源」", () => {
  const tab = indexHtml.slice(indexHtml.indexOf('id="tab-models"'), indexHtml.indexOf('id="tab-agents"'));
  assert.ok(tab.length > 0, "应能找到模型 Tab 区块");
  assert.ok(!tab.includes("来源"), `模型 Tab 用户可见文案不得再出现「来源」：\n${tab}`);
  for (const expected of ["提供商", "提供商 ID", "删除此提供商", "＋ 添加"]) {
    assert.ok(tab.includes(expected), `模型 Tab 应包含「${expected}」`);
  }
});

test("AC-1：设置弹窗动态文案（app.js）统一为「提供商」", () => {
  for (const expected of [
    "添加提供商",
    "内置提供商 · 模型目录来自官方，勾选后可用",
    "自建提供商 · 模型与能力由你定义",
    "还没有配置任何提供商",
    "全部内置提供商都已添加",
    "提供商 ID，如 local-qwen",
    "创建自建提供商",
    "请填写提供商 ID（小写字母开头）",
    "删除提供商「",
    "❌ 请填写提供商 ID",
    "（尚未配置任何提供商，请先在 ⚙ 设置 → 模型中配置）",
    // 票 #269：旧的默认模型下拉提示「未设置（新会话将使用第一个可用提供商）」
    // 已随顶部下拉整体移除，改为模型条目勾选控件的文案。
    "设为默认模型",
  ]) {
    assert.ok(appJs.includes(expected), `app.js 应包含「${expected}」`);
  }
  // 旧文案不得残留（用户可见串层面）
  for (const banned of [
    '"添加来源"', '"还没有配置任何来源"', '"创建自建来源"',
    '"❌ 请填写来源 ID"', '删除来源「',
  ]) {
    assert.ok(!appJs.includes(banned), `app.js 不得再出现旧文案 ${banned}`);
  }
});

test("AC-1：非 provider 语义的「来源」文案保留（会话来源 / 未知来源）", () => {
  assert.ok(appJs.includes("来源：会话 #"), "会话来源标识不是 provider 语义，应保留");
  assert.ok(appJs.includes("未知来源"), "报告/Agent 的未知来源不是 provider 语义，应保留");
});

test("AC-2：GLOSSARY 有「提供商（Provider）」「模型（Model）」「默认模型（Default Model）」词条", async () => {
  const glossary = await readFile(join(WEB_DIR, "..", "..", "GLOSSARY.md"), "utf8");
  assert.match(glossary, /\*\*提供商（Provider）\*\*/);
  assert.match(glossary, /\*\*模型（Model）\*\*/);
  assert.match(glossary, /\*\*默认模型（Default Model）\*\*/);
  assert.match(glossary, /provider 的中文统一叫「提供商」/);
});