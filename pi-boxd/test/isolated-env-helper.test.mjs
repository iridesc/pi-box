// 票 #102 回归：createIsolatedTestEnv 必须摘除继承的任意 PI_BOX*/PORT env，
// 并把平台路径变量统一指向临时根目录（防止平台沙箱 env 泄漏进测试进程）。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIsolatedTestEnv } from "./helpers/isolated-env.mjs";

test("继承的 PI_BOX_*/PI_BOXD_*/PORT 全部被摘除或覆盖", () => {
  // 污染：模拟平台沙箱注入的变量 + 任意未知 PI_BOX_* 变量。
  const polluted = {
    PI_BOX_WORKSPACE: "/polluted/workspace",
    PI_BOX_PROJECTS_DIR: "/polluted/workspace",
    PI_BOX_META_DIR: "/polluted/meta",
    PI_BOXD_DATA_DIR: "/polluted/data",
    PI_BOX_USER_SKILLS_DIR: "/polluted/skills-user",
    PI_BOX_BUILTIN_SKILLS_DIR: "/polluted/skills-builtin",
    PI_BOX_MCP_CONFIG: "/polluted/mcp.json",
    PI_BOX_SANDBOX_DIR: "/polluted/sandboxes",
    PI_BOX_SOME_FUTURE_VAR: "leak",
    PI_BOXD_APP_DIR: "/polluted/app",
    PI_BOXD_WEB_DIR: "/polluted/web",
    PORT: "8790",
  };
  const saved = {};
  for (const [name, value] of Object.entries(polluted)) {
    saved[name] = process.env[name];
    process.env[name] = value;
  }
  try {
    const root = createIsolatedTestEnv("pibox-isolated-env-test-");
    assert.ok(root.startsWith(tmpdir()), `临时根目录应在 tmpdir 下：${root}`);
    assert.ok(!root.includes("/home/agent/.pi-boxd"), "不得指向生产数据目录");

    // 已知路径变量：全部指向临时根下，且目录已建好。
    assert.equal(process.env.PI_BOX_WORKSPACE, join(root, "workspace"));
    assert.equal(process.env.PI_BOX_PROJECTS_DIR, join(root, "workspace"));
    assert.equal(process.env.PI_BOX_META_DIR, join(root, "meta"));
    assert.equal(process.env.PI_BOXD_DATA_DIR, join(root, "data"));
    assert.equal(process.env.PI_BOX_USER_SKILLS_DIR, join(root, "skills-user"));
    assert.equal(process.env.PI_BOX_BUILTIN_SKILLS_DIR, join(root, "skills-builtin"));
    assert.equal(process.env.PI_BOX_MCP_CONFIG, join(root, "mcp.json"));
    assert.ok(existsSync(join(root, "workspace")));
    assert.ok(existsSync(join(root, "meta")));

    // 任意继承的 PI_BOX*（含未知变量）与 PORT 不残留：留下的 PI_BOX* 必须全部指向临时根。
    for (const [name, value] of Object.entries(process.env)) {
      if (name.startsWith("PI_BOX")) {
        assert.ok(String(value).startsWith(root), `残留的继承变量 ${name} 未指向临时根`);
      }
      assert.notEqual(name, "PORT", "残留了继承的 PORT");
    }
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});