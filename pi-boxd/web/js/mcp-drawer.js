import { selected } from "../app.js";
import { claimModal, releaseModal } from "./modal-guard.js";
import { settingsLoadedTabs } from "./settings-tabs.js";
import { el, state } from "./snapshot.js";
import { toggleSwitch } from "./toggle-switch.js";

// 票 #482：app.js / settings.js 拆分后的职责模块。

/** 取 MCP 配置（服务器名 → 配置）：GET /api/mcp，失败按「没有配置」兜底。
 *  票 #130 AC-2：编辑器流程里只调用一次，别处复用它的返回值，不再各自 fetch。 */
export async function fetchMcpConfig() {
  try {
    const response = await fetch("/api/mcp");
    if (!response.ok) return {};
    const data = await response.json();
    return data.mcpServers ?? {};
  } catch {
    return {};
  }
}

/** MCP 列表行的类型文案（票 #577）：`url` 精确等于内部保留标记 → 「内部」，
 *  其余照旧（有 url 是 http，有 command 是 stdio，都没有是 ?）。
 *  保留标记判定与后端 isInternalPiBoxServer（src/mcp-bridge.mjs）同一口径——
 *  精确匹配，其它 internal:// 前缀仍按普通 http 处理，不误判。 */
export function mcpTypeLabel(config) {
  if (config.url === "internal://pi-box") return "内部";
  return config.url ? "http" : (config.command ? "stdio" : "?");
}

/** 面板要的两份数据：MCP 配置 + 连接状态。
 *  票 #130 AC-1：两个请求不互相依赖，用 Promise.all 一次并行发出，拿到结果再去渲染
 *  （原来先 await /api/mcp 再发 /api/mcp/status，白白串行等两次往返）。 */
async function fetchMcpPanelData() {
  const [cfg, status] = await Promise.all([
    fetch("/api/mcp").then((response) => response.json()),
    fetch("/api/mcp/status").then((response) => response.json()),
  ]);
  return { servers: Object.entries(cfg.mcpServers ?? {}), statusCatalog: status.servers ?? [] };
}

// ── MCP Tab ──
export async function renderDrawerMcp(panel) {
  panel.innerHTML = `<div class="drawer-loading">加载中…</div>`;
  const render = async () => {
    const { servers, statusCatalog } = await fetchMcpPanelData();
    // 连接状态：没连上的 server 在列表里直接标出来（之前只写日志，界面上看不到）。
    const statusByServer = new Map(statusCatalog.map((entry) => [entry.server, entry]));
    panel.innerHTML = "";
    const head = el("div", "drawer-section-head");
    head.appendChild(el("h3", "", "🔌 MCP Servers"));
    const addBtn = el("button", "btn-secondary", "＋ 新增");
    addBtn.onclick = () => openMcpForm(null, render);
    head.appendChild(addBtn);
    const retryBtn = el("button", "btn-secondary", "↻ 重连失败项");
    retryBtn.title = "重新连接未连上的 MCP 服务（后台每分钟也会自动重试一次）";
    retryBtn.onclick = async () => {
      retryBtn.disabled = true;
      retryBtn.textContent = "重连中…";
      try {
        const res = await fetch("/api/mcp/retry", { method: "POST" });
        const data = await res.json();
        if (!data.ok) {
          alert(`重连失败：${data.error || "未知错误"}`);
        } else if (data.recovered?.length) {
          alert(`已重连：${data.recovered.join("、")}`);
        } else {
          alert("没有可重连的服务（失败的服务仍未恢复，请看下方错误原因）");
        }
      } catch (error) {
        alert(`重连失败：${error.message}`);
      }
      retryBtn.disabled = false;
      retryBtn.textContent = "↻ 重连失败项";
      await render();
    };
    head.appendChild(retryBtn);
    panel.appendChild(head);
    if (servers.length === 0) {
      panel.appendChild(el("div", "muted drawer-empty", "（还没有配置 MCP server）"));
      return;
    }
    for (const [name, config] of servers) {
      const row = el("div", "drawer-row");
      const left = el("div", "drawer-row-main");
      const title = el("div", "drawer-row-title");
      const type = mcpTypeLabel(config);
      title.textContent = `${name}  ·  ${type}${config.enabled === false ? " · 已禁用" : ""}`;
      left.appendChild(title);
      const desc = el("div", "muted drawer-row-desc");
      desc.textContent = config.description || (type === "stdio" ? config.command : config.url) || "（无描述）";
      left.appendChild(desc);
      // 连接状态：已连接 / 未连接（带原因）/ 已停用
      const stateLine = el("div", "mcp-state-line");
      if (config.enabled === false) {
        stateLine.className = "mcp-state-line muted";
        stateLine.textContent = "⏸ 已停用";
      } else if (statusByServer.get(name)?.connected) {
        const info = statusByServer.get(name);
        stateLine.className = "mcp-state-line ok";
        stateLine.textContent = `✅ 已连接 · ${info.tools?.length ?? 0} 个工具`;
      } else {
        const info = statusByServer.get(name);
        stateLine.className = "mcp-state-line err";
        stateLine.textContent = `❌ 未连接：${info?.error || "原因未知"}`;
        stateLine.title = info?.error || "";
      }
      left.appendChild(stateLine);
      row.appendChild(left);
      const acts = el("div", "drawer-row-actions");
      // 票 #565：启停改用滑动开关并落位行最右端（编辑/测试/删除在前）；端点与 payload 不变。
      const edit = el("button", "tree-settings", "✎");
      edit.title = "编辑";
      edit.onclick = () => openMcpForm({ name, config }, render);
      acts.appendChild(edit);
      const test = el("button", "btn-secondary mcp-test-button", "测试连接");
      test.type = "button";
      test.title = `测试 ${name} 并列出工具`;
      acts.appendChild(test);
      const del = el("button", "tree-settings drawer-danger", "🗑");
      del.title = "删除";
      del.onclick = async () => {
        if (!confirm(`确认删除 MCP server "${name}"？`)) return;
        await fetch("/api/mcp", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, delete: true }),
        });
        settingsLoadedTabs.delete("mcp"); render();
      };
      acts.appendChild(del);
      const toggle = toggleSwitch({
        checked: config.enabled !== false,
        label: "启停",
        onChange: async (checked) => {
          await fetch("/api/mcp", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name, config: { ...config, enabled: checked } }),
          });
          settingsLoadedTabs.delete("mcp"); render();
        },
      });
      acts.appendChild(toggle);
      row.appendChild(acts);
      panel.appendChild(row);
      const testResult = el("div", "mcp-test-result hidden");
      panel.appendChild(testResult);
      test.onclick = async () => {
        test.disabled = true;
        test.textContent = "测试中…";
        testResult.className = "mcp-test-result testing";
        testResult.textContent = "正在连接 MCP 并获取工具列表…";
        try {
          const response = await fetch("/api/mcp/test", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name }),
          });
          const data = await response.json();
          testResult.innerHTML = "";
          if (!response.ok || !data.ok) {
            testResult.className = "mcp-test-result error";
            testResult.appendChild(el("div", "mcp-test-title", `❌ MCP 不可用：${data.error || "连接失败"}`));
            return;
          }
          testResult.className = "mcp-test-result success";
          testResult.appendChild(el("div", "mcp-test-title", `✅ MCP 可用 · ${data.tools.length} 个工具`));
          if (data.tools.length === 0) {
            testResult.appendChild(el("div", "muted", "该 MCP 没有声明可调用工具。"));
          } else {
            const list = el("div", "mcp-tool-list");
            for (const tool of data.tools) {
              const item = el("div", "mcp-tool-item");
              item.appendChild(el("code", "mcp-tool-name", tool.name));
              if (tool.description) item.appendChild(el("span", "mcp-tool-description", tool.description));
              list.appendChild(item);
            }
            testResult.appendChild(list);
          }
        } catch (error) {
          testResult.className = "mcp-test-result error";
          testResult.textContent = `❌ 测试失败：${error.message}`;
        } finally {
          test.disabled = false;
          test.textContent = "测试连接";
        }
      };
    }
  };
  await render();
}

function openMcpForm(existing, onSaved) {
  // 票 #473（AC-1）：同一入口（同名 server / 新建）已打开时忽略重复点击。
  const key = `mcp-form:${existing?.name ?? "new"}`;
  if (!claimModal(key)) return;
  const isNew = !existing;
  const initName = existing?.name ?? "";
  const initCfg = existing?.config ?? { command: "", args: [], env: {}, enabled: true, exposure: "codemode" };
  const overlay = el("div", "drawer-submodal-backdrop");
  const form = el("div", "drawer-submodal");
  form.innerHTML = `
    <h3>${isNew ? "新增" : "编辑"} MCP server</h3>
    <div class="form-row"><label>name</label><input id="mcf-name" type="text" value="${initName}" ${isNew ? "" : "disabled"} placeholder="字母 / 数字 / _ / -"></div>
    <div class="form-row"><label>type</label>
      <select id="mcf-type">
        <option value="stdio" ${!initCfg.url ? "selected" : ""}>stdio</option>
        <option value="http" ${initCfg.url ? "selected" : ""}>http</option>
      </select>
    </div>
    <div id="mcf-stdio">
      <div class="form-row"><label>command</label><input id="mcf-cmd" type="text" value="${initCfg.command ?? ""}" placeholder="例如 npx -y @modelcontextprotocol/server-filesystem"></div>
      <div class="form-row form-row-stack"><label>args</label><textarea id="mcf-args" rows="2" placeholder="每行一个参数">${(initCfg.args ?? []).join("\n")}</textarea></div>
      <div class="form-row form-row-stack"><label>env (K=V 每行一组)</label><textarea id="mcf-env" rows="3" placeholder="API_KEY=xxx\nLOG_LEVEL=info">${Object.entries(initCfg.env ?? {}).map(([k,v]) => `${k}=${v}`).join("\n")}</textarea></div>
    </div>
    <div id="mcf-http" class="hidden">
      <div class="form-row"><label>url</label><input id="mcf-url" type="text" value="${initCfg.url ?? ""}" placeholder="https://..."></div>
      <div class="form-row form-row-stack"><label>headers (K=V 每行一组)</label><textarea id="mcf-headers" rows="3" placeholder="Authorization=Bearer xxx\nX-Custom=value">${Object.entries(initCfg.headers ?? {}).map(([k,v]) => `${k}=${v}`).join("\n")}</textarea></div>
    </div>
    <div class="form-row form-row-stack"><label>description</label><textarea id="mcf-desc" rows="2" placeholder="一句话说明这个 server 的作用">${initCfg.description ?? ""}</textarea></div>
    <div class="form-row"><label>exposure</label>
      <select id="mcf-exposure">
        <option value="codemode" ${initCfg.exposure === "codemode" || !initCfg.exposure ? "selected" : ""}>codemode</option>
        <option value="deferred" ${initCfg.exposure === "deferred" ? "selected" : ""}>deferred</option>
        <option value="direct" ${initCfg.exposure === "direct" ? "selected" : ""}>direct</option>
        <option value="hidden" ${initCfg.exposure === "hidden" ? "selected" : ""}>hidden</option>
      </select>
    </div>
    <div class="form-row"><label>timeout (秒)</label><input id="mcf-timeout" type="number" value="${initCfg.timeout ?? ""}" placeholder="默认 120，浏览器类 MCP 建议 240"></div>
    <div class="form-row"><label>enabled</label><input id="mcf-enabled" type="checkbox" ${initCfg.enabled !== false ? "checked" : ""}></div>
    <div id="mcf-status" class="form-status"></div>
    <div class="form-actions">
      <button id="mcf-cancel" class="btn-secondary" type="button">取消</button>
      <button id="mcf-save" class="btn-primary" type="button">保存</button>
    </div>
  `;
  overlay.appendChild(form);
  document.body.appendChild(overlay);
  const close = () => { releaseModal(key); overlay.remove(); };
  form.querySelector("#mcf-cancel").onclick = close;
  overlay.onclick = (ev) => { if (ev.target === overlay) close(); };
  const typeSel = form.querySelector("#mcf-type");
  const sync = () => {
    form.querySelector("#mcf-stdio").classList.toggle("hidden", typeSel.value !== "stdio");
    form.querySelector("#mcf-http").classList.toggle("hidden", typeSel.value !== "http");
  };
  typeSel.onchange = sync; sync();
  const parseKV = (s) => {
    const out = {};
    for (const line of (s ?? "").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const i = trimmed.indexOf("=");
      if (i > 0) out[trimmed.slice(0, i).trim()] = trimmed.slice(i + 1);
    }
    return out;
  };
  const saveBtn = form.querySelector("#mcf-save");
  saveBtn.onclick = async () => {
    const status = form.querySelector("#mcf-status");
    status.className = "form-status"; status.textContent = "保存中…";
    // 票 #473（AC-3）：请求期间 disable，避免重复提交。
    saveBtn.disabled = true;
    const name = form.querySelector("#mcf-name").value.trim();
    const type = typeSel.value;
    const cfg = {
      enabled: form.querySelector("#mcf-enabled").checked,
      description: form.querySelector("#mcf-desc").value || undefined,
      exposure: form.querySelector("#mcf-exposure").value,
      timeout: Number(form.querySelector("#mcf-timeout").value) || undefined,
    };
    if (type === "stdio") {
      cfg.command = form.querySelector("#mcf-cmd").value.trim();
      const args = form.querySelector("#mcf-args").value
        .split("\n").map((s) => s.trim()).filter(Boolean);
      if (args.length) cfg.args = args;
      const env = parseKV(form.querySelector("#mcf-env").value);
      if (Object.keys(env).length) cfg.env = env;
    } else {
      cfg.url = form.querySelector("#mcf-url").value.trim();
      const headers = parseKV(form.querySelector("#mcf-headers").value);
      if (Object.keys(headers).length) cfg.headers = headers;
    }
    const r = await fetch("/api/mcp", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, config: cfg }),
    });
    const data = await r.json();
    if (!r.ok) { status.className = "form-status err"; status.textContent = `❌ ${data.error || "保存失败"}`; saveBtn.disabled = false; return; }
    close();
    settingsLoadedTabs.delete("mcp"); await onSaved();
  };
}
