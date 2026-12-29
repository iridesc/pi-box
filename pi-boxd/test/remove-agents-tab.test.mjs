// 票 #451：移除系统设置「🌐 Agents」tab + 连带删除快照字段 metaAgents。
//
// 覆盖：
// - AC-1：index.html 不再有「🌐 Agents」按钮与 tab-agents 面板；settings.js 不再有
//   `tab === "agents"` 分支与 renderDrawerAgents（不留死代码）。
// - AC-2/AC-3：源码与测试全仓无 metaAgents 引用；快照静态块 agents 只剩 agentsByProject。
// - AC-4：受影响的既有测试断言同步（快照字段清单、客户端合并 fixture、SSE 重连版本表）。
// - AC-5：元项目 Agent 的管理入口仍在左栏元项目树与助理编辑器里（没被误删）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadFrontendSource } from "./frontend-source.mjs";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(TEST_DIR);
const WEB_DIR = join(ROOT, "web");
const SRC_DIR = join(ROOT, "src");

const html = await readFile(join(WEB_DIR, "index.html"), "utf8");
const appJs = await loadFrontendSource();
const snapshotJs = await readFile(join(WEB_DIR, "js", "snapshot.js"), "utf8");
const settingsJs = await readFile(join(WEB_DIR, "js", "settings.js"), "utf8");
const treeJs = await readFile(join(WEB_DIR, "js", "tree.js"), "utf8");

const srcFiles = (await readdir(SRC_DIR)).filter((f) => f.endsWith(".mjs"));
const srcTexts = new Map();
for (const f of srcFiles) srcTexts.set(f, await readFile(join(SRC_DIR, f), "utf8"));

const testFiles = (await readdir(TEST_DIR)).filter((f) => f.endsWith(".mjs"));

test("AC-1：系统设置不再有「🌐 Agents」按钮与 tab-agents 面板", () => {
  assert.doesNotMatch(html, /data-tab="agents"/, "index.html 不得再有 data-tab=\"agents\"");
  assert.doesNotMatch(html, /🌐 Agents/, "index.html 不得再有「🌐 Agents」按钮");
  assert.doesNotMatch(html, /id="tab-agents"/, "index.html 不得再有 tab-agents 面板");
  assert.doesNotMatch(settingsJs, /tab === "agents"/, "settings.js 不得再有 tab === \"agents\" 分支");
  assert.doesNotMatch(settingsJs, /renderDrawerAgents/, "settings.js 不得再有 renderDrawerAgents");
  assert.doesNotMatch(appJs, /renderDrawerAgents/, "全部前端源码不得再有 renderDrawerAgents");
});

test("AC-2/AC-3：源码与测试全仓无 metaAgents 引用", async () => {
  for (const [name, text] of srcTexts) {
    assert.doesNotMatch(text, /metaAgents/, `src/${name} 不得再有 metaAgents`);
  }
  assert.doesNotMatch(snapshotJs, /metaAgents/, "web/js/snapshot.js 不得再有 metaAgents");
  assert.doesNotMatch(settingsJs, /metaAgents/, "web/js/settings.js 不得再有 metaAgents");
  assert.doesNotMatch(treeJs, /metaAgents/, "web/js/tree.js 不得再有 metaAgents");
  for (const f of testFiles) {
    if (f === "remove-agents-tab.test.mjs") continue; // 本文件自身在注释里提到该字段名
    const text = await readFile(join(TEST_DIR, f), "utf8");
    assert.doesNotMatch(text, /metaAgents/, `test/${f} 不得再有 metaAgents`);
  }
});

test("AC-2：快照静态块 agents 只保留 agentsByProject，维护态空壳同步", () => {
  const cache = srcTexts.get("snapshot-cache.mjs");
  assert.match(cache, /agents: \{\s*agentsByProject,?\s*\}/, "静态块 agents 只剩 agentsByProject");
  const runtime = srcTexts.get("runtime.mjs");
  assert.match(runtime, /agents: \{ agentsByProject: \{\} \}/, "维护态空壳同步去掉 metaAgents");
  const box = srcTexts.get("box-snapshot.mjs");
  assert.doesNotMatch(box, /metaAgents/, "box-snapshot 展平形状不再下发 metaAgents");
});

test("AC-5：元项目 Agent 管理入口仍在左栏元项目树与助理编辑器", () => {
  // 左栏：元项目助理 / Agent 树的编辑入口（⚙ → openAssistantEditor / Agent 编辑）。
  assert.match(treeJs, /const renderAgentNode =/, "左栏仍有 Agent 树渲染");
  assert.match(treeJs, /openAgentEditor\(/, "左栏 Agent 树仍有 Agent 编辑入口");
  // 票 #713：头像不再拼作用域 class / scope title，元项目身份由项目行的
  // tree-project-meta class 区分（头像本身无作用域装饰）。
  assert.match(treeJs, /tree-project tree-project-meta/, "左栏以 tree-project-meta 区分元项目");
  // 助理编辑器：新建直属 Agent（对元项目同一代码路径）。
  assert.match(settingsJs, /openAgentEditor\(\{/, "助理编辑器仍能新建 / 编辑直属 Agent");
  assert.match(settingsJs, /＋ 新建直属 Agent/, "助理编辑器仍提供新建直属 Agent 入口");
});
