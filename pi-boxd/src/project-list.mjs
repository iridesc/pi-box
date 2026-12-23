// 项目列表扫描。从 agents.mjs 拆出（票 #484），
// 职责一句话：扫描可得的项目列表（业务项目 + 元项目）。
import { readdir, stat } from "node:fs/promises";
import { PROJECTS_DIR, META_PROJECT, META_DIR } from "./paths.mjs";

/** 扫描项目列表（PROJECTS_DIR 直接子目录，排除 . 开头的隐藏目录 + 元项目 meta 始终在内） */
export async function listProjects() {
  const projects = new Set();
  try {
    const entries = await readdir(PROJECTS_DIR, { withFileTypes: true });
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith(".")) projects.add(e.name);
    }
  } catch (error) {
    // 判据：ENOENT = PROJECTS_DIR 尚未创建 → 预期分支；其它失败记录供排查，不阻断列表。
    if (error?.code !== "ENOENT") {
      console.warn("[agents] 读取项目目录失败，按空列表返回：", error?.message ?? error);
    }
  }
  // 元项目独立于 PROJECTS_DIR：当 META_DIR 存在时把 "meta" 加入项目列表。
  // stat 失败已就地落 null（目录不存在属预期），try 内没有其它抛出点，无需再包一层 catch。
  const metaStat = await stat(META_DIR).catch(() => null);
  if (metaStat?.isDirectory()) projects.add(META_PROJECT);
  return [...projects].sort((a, b) => {
    if (a === META_PROJECT) return -1;
    if (b === META_PROJECT) return 1;
    return a.localeCompare(b);
  });
}