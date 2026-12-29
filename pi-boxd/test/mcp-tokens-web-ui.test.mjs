// 票 #505 前端回归：系统设置「MCP Token」管理区（AC-1～AC-6 的前端口径）。
// 与仓库既有前端测试同口径：对源码/HTML 做结构性断言（无 DOM 环境）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const WEB_DIR = join(dirname(dirname(fileURLToPath(import.meta.url))), "web");

const html = await readFile(join(WEB_DIR, "index.html"), "utf8");
const settingsTabs = await readFile(join(WEB_DIR, "js", "settings-tabs.js"), "utf8");
const mcpTokensDrawer = await readFile(join(WEB_DIR, "js", "mcp-tokens-drawer.js"), "utf8");

test("AC-1: 新 tab「mcp-tokens」存在，且与既有 tab-mcp 共存", () => {
  assert.match(html, /data-tab="mcp-tokens"/, "index.html 应有 MCP Token 导航项");
  assert.match(html, /id="tab-mcp-tokens"/, "index.html 应有 tab-mcp-tokens 面板");
  // 共存：既有 MCP（pi-box 作为客户端）tab 不被替换或删除。
  assert.match(html, /data-tab="mcp"/, "既有 tab-mcp 必须保留");
  assert.match(html, /id="tab-mcp"/, "既有 tab-mcp 面板必须保留");
  assert.match(settingsTabs, /"tab-mcp-tokens"/, "settings-tabs.js 应把新 tab 纳入显隐切换");
  assert.match(settingsTabs, /renderDrawerMcpTokens\(panel\)/, "settings-tabs.js 应调用新 tab 的渲染函数");
});

test("AC-2: 列表渲染名称 / 创建时间 / 最近使用时间（未使用兜底）/ 启用状态徽标", () => {
  assert.match(mcpTokensDrawer, /token\.name/, "应显示名称");
  assert.match(mcpTokensDrawer, /token\.createdAt/, "应显示创建时间");
  assert.match(mcpTokensDrawer, /token\.lastUsedAt/, "应显示最近使用时间");
  assert.match(mcpTokensDrawer, /t\("mcptokens\.unused"\)/, "lastUsedAt 为 null 时应显示「未使用」（票 #733 走 i18n key）");
  assert.match(mcpTokensDrawer, /t\("mcptokens\.enabled"\)/, "应有启用状态徽标（票 #733 走 i18n key）");
  assert.match(mcpTokensDrawer, /t\("common\.disabled"\)/, "应有停用状态徽标（票 #733 走 i18n key）");
});

test("AC-3: 创建成功后明文只展示一次（带复制按钮），且前端不持久化明文", () => {
  assert.match(mcpTokensDrawer, /navigator\.clipboard\.writeText\(token\)/, "应有复制按钮逻辑");
  assert.match(mcpTokensDrawer, /t\("mcptokens\.secretOnceNote"\)/, "应提示明文只展示一次（票 #733 走 i18n key）");
  // 明文不落任何持久层：关闭弹窗即不可再见（匹配实际调用，不误报注释）。
  assert.doesNotMatch(mcpTokensDrawer, /(localStorage|sessionStorage|indexedDB)\s*[.[]/, "不得把 token 写入持久存储");
});

test("AC-4: 重命名走 PATCH { id, name }，不触碰 token 本体", () => {
  assert.match(mcpTokensDrawer, /method: "PATCH"/, "重命名/启停应走 PATCH");
  assert.match(mcpTokensDrawer, /JSON\.stringify\(\{ id: token\.id, name \}\)/, "重命名只提交 id + name");
});

test("AC-5: 启停走 PATCH { id, enabled }", () => {
  assert.match(mcpTokensDrawer, /JSON\.stringify\(\{ id: token\.id, enabled: !token\.enabled \}\)/, "启停提交取反的 enabled");
});

test("AC-6: 删除走 DELETE /api/mcp-tokens?id=<id> 且有确认", () => {
  assert.match(mcpTokensDrawer, /method: "DELETE"/, "删除应走 DELETE");
  assert.match(mcpTokensDrawer, /\/api\/mcp-tokens\?id=/, "删除应带 id query");
  assert.match(mcpTokensDrawer, /uiConfirm\(/, "删除应有自建确认弹窗步骤（票 #750）");
});

test("所有请求都打到 /api/mcp-tokens（不误碰 tab-mcp 的 /api/mcp）", () => {
  const endpoints = [...mcpTokensDrawer.matchAll(/fetch\("([^"]+)"/g)].map((m) => m[1]);
  assert.ok(endpoints.length > 0, "应有 fetch 调用");
  for (const endpoint of endpoints) {
    assert.match(endpoint, /^\/api\/mcp-tokens/, `端点应为 /api/mcp-tokens，实际 ${endpoint}`);
  }
});