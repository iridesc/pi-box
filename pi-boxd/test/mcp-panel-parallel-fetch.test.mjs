// 票 #130（父 spec #127）：MCP 面板请求并行化 + 编辑器流程 MCP 配置只 fetch 一次。
//
// 覆盖（逐条对应 issue 的 AC）：
// - AC-1：MCP 面板（renderDrawerMcp）渲染时 /api/mcp 与 /api/mcp/status 并行发起 ——
//         两个 fetch 在任何一个 resolve 之前都已发出；拿到两份结果后才渲染列表。
// - AC-2：同一次「打开编辑器」（openAssistantEditor / openAgentEditor）里 /api/mcp 只 fetch 一次。
// - AC-3：既有展示行为不变 —— 未连接的 server 置灰并显示失败原因、已连接显示工具数、已停用显示停用
//         （顺便修掉已连接分支引用未定义变量 stateByServer 的 ReferenceError：改成 statusByServer）。
// - AC-4：本文件即覆盖「并行发起」与「单次 fetch」两个观察点的前端测试。
//
// 沿用既有 seam（同 session-delete-button.test.mjs）：从 web/app.js 逐字切出真实实现，
// 在 vm 里用极简假 DOM 执行，不起网络/服务。
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const _srcDir = dirname(fileURLToPath(import.meta.url));
const APP_JS = join(dirname(_srcDir), "web", "app.js");
const source = await readFile(APP_JS, "utf8");

/** 从 app.js 源文件里按 `function <name>(` 切出顶层函数的完整源码（花括号配平）。
 *  包含前面的 `async `（若有），否则切出来的 async 函数在 vm 里无法 await。 */
function sliceFunction(name) {
  const anchor = source.indexOf(`function ${name}(`);
  assert.ok(anchor >= 0, `web/app.js 里找不到函数 ${name}`);
  const start = source.slice(Math.max(0, anchor - 6), anchor) === "async " ? anchor - 6 : anchor;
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
      if (depth === 0) return source.slice(start, j + 1);
    }
  }
  throw new Error(`函数 ${name} 的源码没切完（花括号不配平）`);
}

/** 极简假 DOM：只提供这些函数用到的接口。 */
function makeFakeDom() {
  const makeNode = (tag) => {
    const node = {
      tagName: String(tag).toUpperCase(),
      className: "",
      textContent: "",
      title: "",
      type: "",
      disabled: false,
      checked: false,
      value: "",
      dataset: {},
      style: {},
      children: [],
      parentElement: null,
      onclick: null,
      onchange: null,
      classList: {
        _set: new Set(),
        add(...names) { for (const name of names) this._set.add(name); },
        remove(...names) { for (const name of names) this._set.delete(name); },
        contains(name) { return this._set.has(name); },
        toggle(name, force) {
          if (force === undefined) {
            if (this._set.has(name)) this._set.delete(name);
            else this._set.add(name);
            return;
          }
          if (force) this._set.add(name);
          else this._set.delete(name);
        },
      },
      setAttribute() {},
      appendChild(child) {
        child.parentElement = this;
        this.children.push(child);
        return child;
      },
      remove() {
        if (!this.parentElement) return;
        this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
        this.parentElement = null;
      },
      querySelector() { return null; },
      querySelectorAll() { return []; },
    };
    let html = "";
    Object.defineProperty(node, "innerHTML", {
      get() { return html; },
      set(value) {
        html = String(value);
        if (html === "") node.children = [];
      },
    });
    return node;
  };
  const document = {
    title: "",
    body: makeNode("body"),
    createElement: makeNode,
    getElementById: () => null,
    querySelectorAll: () => [],
  };
  return { makeNode, document };
}

/** 组装可被 vm 求值的源码：切出 renderDrawerMcp 需要的真实实现。 */
function drawerRuntimeSource() {
  return `
  (() => {
    ${sliceFunction("el")}
    ${sliceFunction("fetchMcpConfig")}
    ${sliceFunction("fetchMcpPanelData")}
    ${sliceFunction("renderDrawerMcp")}
    return { renderDrawerMcp, fetchMcpPanelData, fetchMcpConfig };
  })()
  `;
}

/** 在 vm 里跑 renderDrawerMcp：fetch 用可控的延迟桩，观察请求发出顺序与渲染时机。 */
function buildDrawerRuntime({ fetchImpl }) {
  const dom = makeFakeDom();
  const calls = { fetch: [] };
  const context = {
    document: dom.document,
    fetch: (...args) => {
      calls.fetch.push(args);
      return fetchImpl(...args);
    },
    openMcpForm: () => {},
    alert: () => {},
    settingsLoadedTabs: new Set(),
    console,
  };
  const api = vm.runInNewContext(drawerRuntimeSource(), context);
  return { api, calls, dom };
}

const flush = async (n = 4) => {
  for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r));
};

/**
 * 桩：每个 URL 有一个手动 resolve 的 promise。这样能在「两个请求都没 resolve」的窗口里
 * 断言它们都已发出（串行实现只会发出第一个）。
 */
function makeDeferredFetch() {
  const pending = [];
  const fetchImpl = (url) => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    pending.push({ url, resolve });
    return promise;
  };
  return { fetchImpl, pending };
}

const jsonResponse = (body) => ({ ok: true, status: 200, json: async () => body });

test("AC-1/AC-4：MCP 面板渲染时 /api/mcp 与 /api/mcp/status 并行发起（不等前者回来就发后者）", async () => {
  const { fetchImpl, pending } = makeDeferredFetch();
  const { api, calls, dom } = buildDrawerRuntime({ fetchImpl });
  const panel = dom.makeNode("div");

  const rendering = api.renderDrawerMcp(panel);
  await flush();

  // 关键观察点：两个请求此刻都已发出（串行实现只有 1 个）。
  assert.deepEqual(
    pending.map((p) => p.url).sort(),
    ["/api/mcp", "/api/mcp/status"],
    "两个接口应在同一轮并行发出",
  );
  assert.equal(calls.fetch.length, 2, "面板首屏只发这两个请求");

  // 两个结果都没回来 → 还没开始渲染列表（不显示「加载中」以外的内容）。
  assert.equal(panel.children.length, 0, "拿到两份结果前不应渲染列表");

  // 回包：把 status 先 resolve，再 resolve mcp，模拟乱序返回。
  pending.find((p) => p.url === "/api/mcp/status").resolve(jsonResponse({
    servers: [{ server: "alpha", connected: true, tools: [{ name: "t1" }] }],
  }));
  pending.find((p) => p.url === "/api/mcp").resolve(jsonResponse({
    mcpServers: { alpha: { url: "http://alpha.mcp" } },
  }));
  await rendering;
  await flush();

  assert.ok(panel.children.length > 0, "两份结果回来后应渲染列表");
  const texts = JSON.stringify(panel.children, (key, value) => (key === "parentElement" ? undefined : value));
  assert.match(texts, /alpha/, "应展示 server 名称");
  assert.match(texts, /已连接/, "应展示已连接状态");
});

test("AC-1/AC-4：源码级核对 —— 面板并行用 Promise.all，不再串行 await 两次", () => {
  const fn = sliceFunction("fetchMcpPanelData");
  assert.match(fn, /Promise\.all\(/, "面板数据应用 Promise.all 并行发起");
  assert.match(fn, /\/api\/mcp"/, "包含 /api/mcp 请求");
  assert.match(fn, /\/api\/mcp\/status"/, "包含 /api/mcp/status 请求");

  const drawer = sliceFunction("renderDrawerMcp");
  assert.match(drawer, /await fetchMcpPanelData\(\)/, "renderDrawerMcp 走并行取数 helper");
  assert.doesNotMatch(
    drawer,
    /await \(await fetch\("\/api\/mcp"\)\)\.json\(\)/,
    "不得再串行先 await /api/mcp 再发 /api/mcp/status",
  );
});

test("AC-3：既有展示行为不变 —— 未连接置灰 + 显示失败原因、已停用、已连接工具数", async () => {
  const { fetchImpl } = (() => {
    const responses = {
      "/api/mcp": jsonResponse({
        mcpServers: {
          broken: { url: "http://broken.mcp" },
          off: { url: "http://off.mcp", enabled: false },
          good: { url: "http://good.mcp" },
        },
      }),
      "/api/mcp/status": jsonResponse({
        servers: [
          { server: "broken", connected: false, error: "连接超时" },
          { server: "good", connected: true, tools: [{ name: "a" }, { name: "b" }] },
        ],
      }),
    };
    return {
      fetchImpl: async (url) => responses[url],
    };
  })();
  const { api, dom } = buildDrawerRuntime({ fetchImpl });
  const panel = dom.makeNode("div");
  await api.renderDrawerMcp(panel);
  await flush();

  const dump = JSON.stringify(panel.children, (key, value) => (key === "parentElement" ? undefined : value));
  assert.match(dump, /broken/, "列出 broken");
  assert.match(dump, /off/, "列出 off");
  assert.match(dump, /good/, "列出 good");
  assert.match(dump, /已停用/, "enabled:false 显示已停用");
  assert.match(dump, /未连接：连接超时/, "未连接时显示失败原因");
  assert.match(dump, /已连接 · 2 个工具/, "已连接显示工具数");
});

// ── AC-2：编辑器流程里 /api/mcp 只 fetch 一次 ───────────────────────────────

/**
 * 两处编辑器在顶部用 fetchMcpConfig() 取一次，再把 enabledMcpNames 传给 MCP 模块。
 * 用源码级 + 调用计数两层验证：
 *  1) 两个 editor 函数体里都不再直接 `fetch("/api/mcp")`，只调用一次 fetchMcpConfig()；
 *  2) 在 vm 里实际调用 fetchMcpConfig() 只发一次请求，且 MCP 启用判定用的是同一份结果。
 */
test("AC-2/AC-4：openAssistantEditor / openAgentEditor 只 fetch /api/mcp 一次", () => {
  for (const name of ["openAssistantEditor", "openAgentEditor"]) {
    const fn = sliceFunction(name);
    assert.doesNotMatch(fn, /fetch\("\/api\/mcp"\)/, `${name} 不得直接 fetch /api/mcp`);
    const calls = fn.match(/await fetchMcpConfig\(\)/g) ?? [];
    assert.equal(calls.length, 1, `${name} 应恰好调用一次 fetchMcpConfig()`);
  }
});

test("AC-2/AC-4：fetchMcpConfig 只发一次请求并在流程内复用同一份结果", async () => {
  const dom = makeFakeDom();
  const calls = { fetch: [] };
  const context = {
    document: dom.document,
    fetch: (...args) => {
      calls.fetch.push(args);
      return Promise.resolve(jsonResponse({
        mcpServers: { alpha: { url: "http://alpha" }, off: { url: "http://off", enabled: false } },
      }));
    },
    console,
  };
  const runtime = `
  (() => {
    ${sliceFunction("fetchMcpConfig")}
    ${sliceFunction("appendMcpPicker")}
    ${sliceFunction("el")}
    return { fetchMcpConfig, appendMcpPicker };
  })()
  `;
  const api = vm.runInNewContext(runtime, context);

  // 模拟编辑器流程顶部取一次 → 同一份结果既用于 enabledMcpNames 也用于 MCP 模块。
  const mcpServers = await api.fetchMcpConfig();
  const enabledMcpNames = new Set(
    Object.entries(mcpServers).filter(([, config]) => config.enabled !== false).map(([name]) => name),
  );
  const container = dom.makeNode("div");
  api.appendMcpPicker(container, {
    catalog: [{ server: "alpha", tools: [{ name: "t1" }] }],
    status: [{ server: "alpha", connected: true }],
    selectedServers: new Set(["alpha", "off"]),
    selectedTools: new Set(),
    isEnabled: (name) => enabledMcpNames.has(name),
  });

  assert.equal(calls.fetch.length, 1, "整个编辑器流程只有一次 /api/mcp 请求");
  assert.equal(calls.fetch[0][0], "/api/mcp");
  assert.deepEqual([...enabledMcpNames], ["alpha"], "启用判定复用同一份 MCP 配置");
  // 面板本身不再额外拉 /api/mcp：MCP 模块用的是 toolCatalogData 里的 mcp/mcpStatus。
  const dump = JSON.stringify(container, (key, value) => (key === "parentElement" ? undefined : value));
  assert.match(dump, /alpha/, "MCP 模块仍展示 server 列表");
});

test("AC-2：openAssistantEditor / openAgentEditor 的 MCP 模块仍走 toolCatalogData 的 mcp/mcpStatus", () => {
  for (const name of ["openAssistantEditor", "openAgentEditor"]) {
    const fn = sliceFunction(name);
    assert.match(fn, /catalog:\s*toolCatalogData\.mcp \?\? \[\]/, `${name} 仍展示 mcp 目录`);
    assert.match(fn, /status:\s*toolCatalogData\.mcpStatus \?\? \[\]/, `${name} 仍展示 mcpStatus`);
    assert.match(fn, /isEnabled:\s*\(name\) => enabledMcpNames\.has\(name\)/, `${name} 启用判定复用同一份配置`);
  }
});

test("AC-1：全页只有一处 /api/mcp 的 GET 入口（fetchMcpConfig）与一处并行面板取数", () => {
  const getFetches = [...source.matchAll(/fetch\("\/api\/mcp"\)/g)];
  assert.equal(getFetches.length, 2, "GET /api/mcp 只出现在 fetchMcpConfig 与 fetchMcpPanelData 两处");
  const postFetches = [...source.matchAll(/fetch\("\/api\/mcp", \{/g)];
  assert.equal(postFetches.length, 3, "写入类 POST /api/mcp 保持原样（启停 / 删除 / 保存表单）");
});
