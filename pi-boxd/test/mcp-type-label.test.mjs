// 票 #577：🔌 MCP 列表把 internal://pi-box 识别为「内部」而非 http。
// 覆盖：AC-1（内部保留标记 → 「内部」）、AC-2（http / stdio / ? 既有行为不回归）、
// AC-3（精确匹配：其它 internal:// 前缀仍按 http）、
// AC-4（前后端同一判定口径：与后端 isInternalPiBoxServer 交叉核对，
//       且测试输入直接取后端导出的 INTERNAL_PI_BOX_URL，不在测试里复制字符串常量）。
// 隔离纪律：helpers/isolated-env.mjs 在任何动态 import ../src/* 之前隔离 env。
import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { createIsolatedTestEnv } from "./helpers/isolated-env.mjs";
import { loadFrontendSource, sliceFunction } from "./frontend-source.mjs";
import { setLocale, t } from "../web/js/i18n.js";

// 票 #733：界面文案已迁移到 i18n 字典；本文件断言口径仍是中文，
// 统一切到 zh locale，并把 t 注入全局（new Function 切片代码在全局作用域求值）。
setLocale("zh");
globalThis.t = t;

const root = createIsolatedTestEnv("pibox-mcp-type-label-");
assert.ok(process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir()));
assert.ok(!process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd"));
assert.ok(root.startsWith(tmpdir()));

// 前端真实实现：从拼接源码切出 mcpTypeLabel（生产代码同一份判定，不在测试里重写）。
const source = await loadFrontendSource();
const mcpTypeLabel = eval(`(${sliceFunction(source, "mcpTypeLabel")})`);

// 渲染路径确实消费该函数（防止切出来的函数与列表渲染脱节）。
assert.ok(source.includes("mcpTypeLabel(config)"), "renderDrawerMcp 应通过 mcpTypeLabel(config) 取类型文案");

// 后端同一口径的判定与保留标记常量（生产代码 SSOT，不复制粘贴字面量）。
const { isInternalPiBoxServer, INTERNAL_PI_BOX_URL } = await import("../src/mcp-bridge.mjs");

test("AC-1：url 为内部保留标记时类型文案是「内部」", () => {
  assert.equal(mcpTypeLabel({ url: INTERNAL_PI_BOX_URL }), "内部");
});

test("AC-2：普通 http / stdio / 空配置不回归", () => {
  assert.equal(mcpTypeLabel({ url: "https://example.com/mcp" }), "http");
  assert.equal(mcpTypeLabel({ command: "npx" }), "stdio");
  assert.equal(mcpTypeLabel({}), "?");
});

test("AC-3：其它 internal:// 前缀精确匹配不中，仍按 http", () => {
  const otherInternal = INTERNAL_PI_BOX_URL.replace("pi-box", "other");
  assert.notEqual(otherInternal, INTERNAL_PI_BOX_URL);
  assert.equal(mcpTypeLabel({ url: otherInternal }), "http");
  assert.equal(mcpTypeLabel({ url: `${INTERNAL_PI_BOX_URL}/extra` }), "http");
});

test("AC-4：前端「内部」判定与后端 isInternalPiBoxServer 同口径", () => {
  const cases = [
    { url: INTERNAL_PI_BOX_URL },
    { url: INTERNAL_PI_BOX_URL.replace("pi-box", "other") },
    { url: "https://example.com/mcp" },
    { command: "npx" },
    {},
  ];
  for (const config of cases) {
    assert.equal(
      mcpTypeLabel(config) === "内部",
      isInternalPiBoxServer(config),
      `口径不一致：${JSON.stringify(config)}`,
    );
  }
});