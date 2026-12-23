// 项目级元数据（project.json）读写。从 agents.mjs 拆出（票 #484），
// 职责一句话：项目 .pi/project.json 的读与单字段更新（图标 / 报告开关）。
import { readFile, writeFile, mkdir, unlink } from "node:fs/promises";
import { join, dirname } from "node:path";
import { PROJECTS_DIR, META_PROJECT } from "./paths.mjs";
import { normalizeIcon } from "./entity-icons.mjs";

function projectMetaPath(projectName) {
  return join(PROJECTS_DIR, projectName, ".pi", "project.json");
}

/** 读项目图标；无自定义时返回 null（前端回落到 📁）。 */
export async function loadProjectIcon(projectName) {
  if (projectName === META_PROJECT) return null;
  try {
    const meta = JSON.parse(await readFile(projectMetaPath(projectName), "utf-8"));
    return normalizeIcon(meta?.icon) ?? null;
  } catch {
    return null;
  }
}

/** 读 project.json；缺失 / 损坏一律当作空对象（各字段各自回落默认值，票 #452）。 */
async function readProjectMeta(file) {
  try {
    return JSON.parse(await readFile(file, "utf-8")) ?? {};
  } catch {
    return {};
  }
}

/** 保存项目图标；null 表示删除自定义图标。
 *  只增删 icon 字段，project.json 里的其余字段（如 reportsEnabled）原样保留（票 #452）；
 *  文件里没有任何字段剩下时才删除文件本身。 */
export async function saveProjectIcon(projectName, icon) {
  if (projectName === META_PROJECT) {
    throw new Error("元项目图标固定，不可修改");
  }
  const file = projectMetaPath(projectName);
  const normalized = normalizeIcon(icon);
  const meta = await readProjectMeta(file);
  if (normalized === null) {
    delete meta.icon;
    if (Object.keys(meta).length === 0) {
      await unlink(file).catch(() => {
        // 判据：meta 已空 + icon 已清 → 删掉残留文件；并发删除/已不存在时失败无妨（幂等）。
      });
      return null;
    }
  } else {
    meta.icon = normalized;
  }
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(meta, null, 2)}\n`, "utf-8");
  return normalized;
}

/** 读项目「是否启用报告功能」；project.json 缺失 / 字段缺失一律 false（默认关，票 #452）。 */
export async function loadProjectReportsEnabled(projectName) {
  const meta = await readProjectMeta(projectMetaPath(projectName));
  return meta.reportsEnabled === true;
}

/** 保存项目「是否启用报告功能」；只改 reportsEnabled 字段，其余字段（icon 等）保留。 */
export async function saveProjectReportsEnabled(projectName, enabled) {
  if (projectName === META_PROJECT) {
    throw new Error("元项目不提供报告开关");
  }
  const file = projectMetaPath(projectName);
  const meta = await readProjectMeta(file);
  meta.reportsEnabled = Boolean(enabled);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(meta, null, 2)}\n`, "utf-8");
  return meta.reportsEnabled;
}