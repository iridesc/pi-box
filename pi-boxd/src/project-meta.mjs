// 项目级元数据（project.json → durable 文档 ProjectMetas，票 #484 / 票 #528）。
// 职责一句话：项目元信息（图标 / 报告开关）的读与单字段更新；
// key = 项目名，值就是原 project.json 的对象（其余字段原样保留）。
import { META_PROJECT } from "./paths.mjs";
import { normalizeIcon } from "./entity-icons.mjs";
import { ProjectMetas, snapshotConfigDoc, writeFamilyDoc } from "./config-docs.mjs";

/** 读项目图标；无自定义时返回 null（前端回落到 📁）。
 *  非法值（历史脏数据）同样回落 null，不阻断调用方（与文件时代 try/catch 语义一致）。 */
export async function loadProjectIcon(projectName) {
  if (projectName === META_PROJECT) return null;
  try {
    const meta = await snapshotConfigDoc(ProjectMetas, projectName);
    return normalizeIcon(meta?.icon) ?? null;
  } catch {
    return null;
  }
}

/** 读项目元信息；文档无值一律当作空对象（各字段各自回落默认值，票 #452）。 */
async function readProjectMeta(projectName) {
  const meta = await snapshotConfigDoc(ProjectMetas, projectName);
  return meta && typeof meta === "object" ? meta : {};
}

/** 保存项目图标；null 表示删除自定义图标。
 *  只增删 icon 字段，其余字段（如 reportsEnabled）原样保留（票 #452）；
 *  元信息里没有任何字段剩下时写入空对象（票 #528：与旧「删除空文件」等价——
 *  各读路径对空对象与无文档的回落一致）。 */
export async function saveProjectIcon(projectName, icon) {
  if (projectName === META_PROJECT) {
    throw new Error("Meta-project icon is fixed and cannot be changed");
  }
  const normalized = normalizeIcon(icon);
  const meta = await readProjectMeta(projectName);
  if (normalized === null) {
    delete meta.icon;
    if (Object.keys(meta).length === 0) {
      await writeFamilyDoc(ProjectMetas, projectName, {});
      return null;
    }
  } else {
    meta.icon = normalized;
  }
  await writeFamilyDoc(ProjectMetas, projectName, meta);
  return normalized;
}

/** 读项目「是否启用报告功能」；元信息缺失 / 字段缺失一律 false（默认关，票 #452）。 */
export async function loadProjectReportsEnabled(projectName) {
  const meta = await readProjectMeta(projectName);
  return meta.reportsEnabled === true;
}

/** 保存项目「是否启用报告功能」；只改 reportsEnabled 字段，其余字段（icon 等）保留。 */
export async function saveProjectReportsEnabled(projectName, enabled) {
  if (projectName === META_PROJECT) {
    throw new Error("Meta-project does not provide a reports toggle");
  }
  const meta = await readProjectMeta(projectName);
  meta.reportsEnabled = Boolean(enabled);
  await writeFamilyDoc(ProjectMetas, projectName, meta);
  return meta.reportsEnabled;
}