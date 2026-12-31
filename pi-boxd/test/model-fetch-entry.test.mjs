// 「获取模型」统一入口（票 #806）：
//  AC-1 内置与自建渲染同一入口/结果区（静态断言：目录区不再按来源隐藏）；
//  AC-5 在线不可达的降级文案（内置）与后端错误原样展示（自建，异步路径由 verifier 动态复核）；
//  AC-6 anthropic-messages 协议只提示、不发起请求（门禁判定为同步纯函数）；
//  AC-7 强制刷新携带 force:true（跳过服务端窗口期）。
// 行为检查沿用仓库既有 seam：从前端源码按函数名切出真实实现，在 vm 沙箱里跑。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import vm from "node:vm";
import { loadFrontendSource, sliceFunction, WEB_DIR } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 本文件断言口径是 zh 文案；t 注入沙箱全局（切片代码在全局作用域求值）。
setLocale("zh");

const frontend = await loadFrontendSource();
const indexHtml = await readFile(join(WEB_DIR, "index.html"), "utf8");
const modelSourceFormJs = await readFile(join(WEB_DIR, "js", "model-source-form.js"), "utf8");

/** 把三个同步纯函数装进 vm 沙箱（真实实现逐字切片）。 */
function setup(state = {}) {
  const source = [
    sliceFunction(frontend, "fetchModelsRequestBody"),
    sliceFunction(frontend, "customProtocolUnsupported"),
    sliceFunction(frontend, "catalogStatusText"),
  ].join("\n");
  const sandbox = { t, ...state };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return sandbox;
}

// ── AC-1：入口统一 ──────────────────────────────────────────────────────────

test("AC-1：获取模型与刷新按钮、协议分档说明都在 index.html 的目录区里", () => {
  assert.match(indexHtml, /id="fetch-models"/, "应有统一的获取模型按钮");
  assert.match(indexHtml, /id="refresh-models"/, "应有强制刷新按钮（AC-7）");
  assert.match(indexHtml, /id="cfg-catalog-protocol-hint"/, "应有自建协议分档说明位");
  assert.match(indexHtml, /id="cfg-model-catalog-title"/, "目录标题位由 JS 填字典文案");
});

test("AC-1：目录结果区不再按来源隐藏（内置与自建共用同一结果区）", () => {
  assert.doesNotMatch(
    modelSourceFormJs,
    /getElementById\("source-catalog-row"\)/,
    "source-catalog-row 不应再被按 builtin 切换显隐",
  );
  assert.match(
    modelSourceFormJs,
    /cfg-catalog-protocol-hint/,
    "协议分档说明应由表单渲染逻辑按来源切换",
  );
});

// ── AC-6：协议分档门禁 ──────────────────────────────────────────────────────

test("AC-6：anthropic-messages 自建来源判为不支持（只提示），其它情形照常获取", () => {
  const box = setup();
  assert.equal(box.customProtocolUnsupported(false, "anthropic-messages"), true, "自建 + anthropic-messages 不发起请求");
  assert.equal(box.customProtocolUnsupported(false, "openai-completions"), false, "自建 + openai-completions 在线获取");
  assert.equal(box.customProtocolUnsupported(true, "anthropic-messages"), false, "内置来源不受协议分档影响");
});

// ── AC-7 / 请求体：强制刷新与表单值携带 ────────────────────────────────────

test("AC-7：内置来源的强制刷新在请求体里携带 force:true，普通获取不带", () => {
  const box = setup();
  const plain = { ...box.fetchModelsRequestBody({
    builtin: true, provider: "minimax-cn", force: false, baseUrl: "", api: "", apiKey: "",
  }) };
  assert.deepEqual(plain, { provider: "minimax-cn" });
  const forced = { ...box.fetchModelsRequestBody({
    builtin: true, provider: "minimax-cn", force: true, baseUrl: "", api: "", apiKey: "",
  }) };
  assert.deepEqual(forced, { provider: "minimax-cn", force: true });
});

test("AC-3/AC-7：自建来源携带 online:true 与表单当前值；掩码回落时 apiKey 为空则不携带", () => {
  const box = setup();
  const body = { ...box.fetchModelsRequestBody({
    builtin: false, provider: "local-qwen", force: false,
    baseUrl: "http://192.168.1.10:8000/v1", api: "openai-completions", apiKey: "",
  }) };
  assert.deepEqual(body, {
    provider: "local-qwen", online: true,
    baseUrl: "http://192.168.1.10:8000/v1", api: "openai-completions",
  });
  assert.equal("apiKey" in body, false, "空 apiKey 不携带（后端回落已保存 key）");
  const withKey = box.fetchModelsRequestBody({
    builtin: false, provider: "local-qwen", force: false,
    baseUrl: "http://x/v1", api: "openai-completions", apiKey: "sk-typed",
  });
  assert.equal(withKey.apiKey, "sk-typed", "用户新输入的 key 随请求携带");
});

// ── AC-5：失败与降级文案 ────────────────────────────────────────────────────

test("AC-5：内置在线不可达时状态文案为「使用内建目录（在线不可达）」，不是空列表口径", () => {
  const box = setup();
  const text = box.catalogStatusText({
    builtin: true, online: { status: "unreachable", reason: "network" }, count: 5,
  });
  assert.equal(text, t("models.usingBuiltinCatalogOnlineUnreachable"));
  assert.notEqual(text, t("models.noModelCanBeAdded"), "降级时不得显示「没有可添加的模型」");
});

test("AC-5/AC-7：在线正常与自建成功都显示目录条目数", () => {
  const box = setup();
  assert.equal(
    box.catalogStatusText({ builtin: true, online: { status: "ok" }, count: 7 }),
    t("addsource.catalogContainsCountModels", { count: 7 }),
  );
  assert.equal(
    box.catalogStatusText({ builtin: false, online: undefined, count: 3 }),
    t("addsource.catalogContainsCountModels", { count: 3 }),
  );
});