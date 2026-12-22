// 测试引导共享 helper（票 #102）：在 import 任何 src/* 之前隔离平台环境变量。
//
// 背景：流水线 agent 的 shell 继承平台注入的 PI_BOX_*/PI_BOXD_* 沙箱变量与 PORT。
// src/paths.mjs 等模块在 import 时把 env 固化成常量——漏覆盖哪个变量，它就泄漏进
// 测试进程，测试在容器内跑全量时会误判成回归（#74 测试轮的 T-1）。
//
// 约定：需要隔离 env 的测试文件在**任何动态 import("../src/...") 之前**先调用
// createIsolatedTestEnv()；它会：
// 1. 从 process.env 摘除全部 PI_BOX 前缀变量（含 PI_BOXD_*）与 PORT——之后测试
//    文件按需自行设置（如 PI_BOX_FAUX_TOKENS_PER_SEC）；
// 2. 建一个临时根目录，把 7 个平台路径变量全部指向根下固定子路径。
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** 平台会注入到子进程环境里的路径变量（与 src/runtime-guard.mjs 的 SANDBOX_PATH_VARS 同一份清单）。 */
const ISOLATED_PATH_VARS = Object.freeze({
  PI_BOX_WORKSPACE: "workspace",
  PI_BOX_PROJECTS_DIR: "workspace",
  PI_BOX_META_DIR: "meta",
  PI_BOXD_DATA_DIR: "data",
  PI_BOX_USER_SKILLS_DIR: "skills-user",
  PI_BOX_BUILTIN_SKILLS_DIR: "skills-builtin",
  PI_BOX_MCP_CONFIG: "mcp.json",
});

/**
 * 摘除继承的平台 env 并把路径变量指向新的临时根目录。
 * @param {string} prefix 临时目录前缀（每个测试文件用自己的前缀，便于定位）
 * @returns {string} 临时根目录绝对路径
 */
export function createIsolatedTestEnv(prefix) {
  for (const name of Object.keys(process.env)) {
    // PI_BOX 前缀同时覆盖 PI_BOX_* 与 PI_BOXD_*；PORT 是生产服务端口，
    // 测试进程不允许继承（否则会绑到 8790 这类真实端口上）。
    if (name === "PORT" || name.startsWith("PI_BOX")) delete process.env[name];
  }
  const root = mkdtempSync(join(tmpdir(), prefix));
  for (const [name, relative] of Object.entries(ISOLATED_PATH_VARS)) {
    process.env[name] = join(root, relative);
  }
  // 目录约定与生产回落一致：workspace 与 meta 预先建好，其余由使用方按需建。
  mkdirSync(join(root, "workspace"), { recursive: true });
  mkdirSync(join(root, "meta"), { recursive: true });
  return root;
}