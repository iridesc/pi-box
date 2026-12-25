// 票 #541：/api/system 回出构建期注入的 commit/buildTime 与 package.json version。
// 三种情形：注入值 / 未注入 / version 读取。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "pibox-system-version-"));
process.env.PI_BOX_WORKSPACE = join(root, "workspace");
process.env.PI_BOX_PROJECTS_DIR = join(root, "workspace");
process.env.PI_BOX_META_DIR = join(root, "meta");
process.env.PI_BOXD_DATA_DIR = join(root, "data");
process.env.PI_BOX_USER_SKILLS_DIR = join(root, "skills-user");
process.env.PI_BOX_BUILTIN_SKILLS_DIR = join(root, "skills-builtin");
process.env.PI_BOX_MCP_CONFIG = join(root, "mcp.json");
delete process.env.PI_BOX_GIT_SHA;
delete process.env.PI_BOX_BUILD_TIME;

// 隔离断言：数据目录必须指向临时目录（pi-box-runtime-guard）。
if (!process.env.PI_BOXD_DATA_DIR.startsWith(tmpdir())
    || process.env.PI_BOXD_DATA_DIR.includes("/home/agent/.pi-boxd")) {
  console.error("DATA_DIR 未隔离，拒绝执行");
  process.exit(1);
}

const { systemRoute } = await import("../src/routes-system.mjs");

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

function mockRes() {
  return {
    status: null, headers: null, body: "", ended: false,
    writeHead(code, headers) { this.status = code; this.headers = headers; return this; },
    end(chunk) { if (chunk !== undefined) this.body += chunk; this.ended = true; return this; },
  };
}

async function getContainer() {
  const route = systemRoute()["/api/system"];
  const res = mockRes();
  await route.handler({}, res);
  assert.equal(res.status, 200);
  return JSON.parse(res.body).container;
}

test("注入时：commit 取前 7 位短 sha，buildTime 原样返回", async () => {
  process.env.PI_BOX_GIT_SHA = "0123456789abcdef0123456789abcdef01234567";
  process.env.PI_BOX_BUILD_TIME = "2026-12-25T00:00:00Z";
  try {
    const c = await getContainer();
    assert.equal(c.commit, "0123456");
    assert.equal(c.buildTime, "2026-12-25T00:00:00Z");
  } finally {
    delete process.env.PI_BOX_GIT_SHA;
    delete process.env.PI_BOX_BUILD_TIME;
  }
});

test("未注入时：commit/buildTime 回字符串 unknown，不抛错", async () => {
  const c = await getContainer();
  assert.equal(c.commit, "unknown");
  assert.equal(c.buildTime, "unknown");
});

test("version 取 pi-boxd/package.json 的 version", async () => {
  const { version } = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  );
  const c = await getContainer();
  assert.equal(c.version, version);
});