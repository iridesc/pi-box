// Agent 定义的读写、保存回滚与删除。从 agents.mjs 拆出（票 #484），
// 职责一句话：Agent 定义（数据库形态）的读 / 写 / 带回滚保存 / 删除。
import { META_PROJECT } from "./paths.mjs";
import { canonicalAgentPath } from "./agent-paths.mjs";
import {
  isAgentDefStoreBound,
  getAgentDef,
  createAgentDef,
  updateAgentDef,
  restoreAgentDef,
  retireAgentDefSelf,
  deleteAgentDef as deleteAgentDefsSubtree,
  renameAgentSubtree as renameAgentDefsSubtree,
} from "./agent-def-store.mjs";
import { listAgentTree } from "./agent-tree.mjs";

/** 读 agent 定义（数据库）。找不到返回 null。
 *  路径规范化与写入路径完全一致（都走 canonicalAgentPath）。 */
export async function loadAgentDef(projectName, agentPath) {
  const canonical = canonicalAgentPath(agentPath);
  if (!isAgentDefStoreBound()) return null; // 纯逻辑场景：存储层未绑定 = 没有定义
  const def = await getAgentDef(projectName, canonical);
  if (def === null) return null;
  // 票 #179：存储层 def 新增了 name 字段（助理专用）；Agent 的名字恒由
  // 路径末段派生，展开顺序保证它覆盖存储层的 name（Agent 身份 = 路径）。
  return {
    ...def,
    name: canonical.split("/").pop(),
    path: canonical,
    scope: projectName === META_PROJECT ? "meta" : "project",
  };
}

/** 保存 agent 定义（数据库）。agentPath 是相对路径（如 "research/web"）；未传时用 name。
 *  未传 icon / reports / mcpTools / sessionMode / heredity / compaction 时保留已有值，
 *  避免在编辑器里改配置时把它们冲掉（合并语义由 agent-def-store 统一实现，
 *  与文件时代 saveAgentFile 的部分更新语义一致）。
 *  返回定义的规范路径（文件时代返回落盘文件路径）。 */
export async function saveAgentFile(projectName, name, scope, def, agentPath = null) {
  const target = canonicalAgentPath(agentPath ?? name);
  const existing = await getAgentDef(projectName, target);
  if (existing === null) await createAgentDef(projectName, target, def);
  else await updateAgentDef(projectName, target, def);
  return target;
}

/**
 * 保存 Agent 定义（数据库形态，票 #156）：可选地先做子树迁移与引用迁移，
 * 任何一步失败都回滚定义、子树位置与会话引用，避免半提交。
 *
 * 与文件时代的等价性：
 *   - 子树迁移在单个 commit 事务里整体搬家（含各成员 revision 历史）；
 *   - 保存前备份旧定义（迁移时备份源路径），失败时原样恢复（restoreAgentDef
 *     不做字段合并，保证逐字段还原）；保存前不存在定义则单点撤销刚创建的文档；
 *   - 回滚未完成时抛出同时包含原始错误与回滚错误的错误，接口层可观测。
 */
export async function saveAgentWithRollback(projectName, {
  name,
  scope,
  fields,
  agentPath = null,
  oldName = null,
  oldPath = null,
  migrateReferences = null,
  sync = null,
}) {
  const fromPath = oldPath ?? (oldName && oldName !== name ? oldName : null);
  const toPath = agentPath ?? (oldName && oldName !== name ? name : null);
  const targetPath = agentPath ?? name;
  const migration = fromPath && toPath && fromPath !== toPath ? { from: fromPath, to: toPath } : null;
  // 副作用阶段开始前备份旧定义：任一迁移/保存/同步失败时恢复存储与会话引用。
  const backup = await getAgentDef(projectName, migration ? migration.from : targetPath);
  // 只有迁移实际成功、或保存阶段已开始，才需要/能够回滚对应副作用；
  // 不能靠「目标路径是否存在」推断，因为目标位置可能是迁移前就已有的无关定义。
  let migrationApplied = false;
  let saveAttempted = false;
  try {
    if (migration) {
      await renameAgentDefsSubtree(projectName, migration.from, migration.to);
      migrationApplied = true;
      if (migrateReferences) await migrateReferences(migration.from, migration.to);
    }
    saveAttempted = true;
    const saved = await saveAgentFile(projectName, name, scope, fields, agentPath);
    if (sync) await sync({ agentName: agentPath ?? name });
    return saved;
  } catch (error) {
    let rollbackFailure = null;
    try {
      if (saveAttempted) {
        if (backup !== null) {
          await restoreAgentDef(projectName, targetPath, backup);
        } else {
          // 保存前不存在定义：单点撤销刚创建的文档（不动后代，等价 unlink 单文件）。
          await retireAgentDefSelf(projectName, targetPath);
        }
      }
      if (migrationApplied) {
        await renameAgentDefsSubtree(projectName, migration.to, migration.from);
        if (migrateReferences) await migrateReferences(migration.to, migration.from);
      }
    } catch (rollbackError) {
      console.error(`[agents] 保存失败且回滚未完成 ${projectName}/${targetPath}: ${rollbackError.message}`);
      rollbackFailure = rollbackError;
    }
    if (rollbackFailure) {
      throw new Error(`Save failed and rollback did not complete: ${error.message} (rollback error: ${rollbackFailure.message})`, { cause: error });
    }
    throw error;
  }
}

/** 删除前的只读影响面：目标本体 + 它的整棵子树（不修改任何定义）。
 *  locked 列出子树（含目标自身）里被锁定的节点，上层据此拒绝整次删除。 */
export async function planAgentDeletion(projectName, agentPath, scope) {
  const canonical = canonicalAgentPath(agentPath);
  const tree = await listAgentTree(projectName);
  const targets = [];
  for (const node of tree) {
    if (node.path === canonical || node.path.startsWith(`${canonical}/`)) {
      targets.push({ path: node.path, name: node.name, depth: node.depth, locked: !!node.locked });
    }
  }
  targets.sort((a, b) => a.path.localeCompare(b.path));
  return { path: canonical, targets, locked: targets.filter((t) => t.locked).map((t) => t.path) };
}

/** 删除 Agent 及其整棵子树（先确认无 locked 后代；目标不存在视为成功）。 */
export async function deleteAgentSubtree(projectName, agentPath, scope) {
  const canonical = canonicalAgentPath(agentPath);
  const plan = await planAgentDeletion(projectName, canonical, scope);
  if (plan.locked.length > 0) {
    throw new Error(`Deletion refused: subtree contains locked agents (locked=true): ${plan.locked.join(", ")}. Use tools:[] to soft-disable instead.`);
  }
  return await deleteAgentDefsSubtree(projectName, canonical);
}

/** 删除单个 agent 定义。locked=true 拒绝；不存在也算成功。
 *  agentPath 给出时按路径定位（嵌套 Agent 的身份是路径）。
 *  带后代的递归删除走 deleteAgentSubtree（票 #10）。 */
export async function deleteAgentFile(projectName, name, scope, agentPath = null) {
  const target = canonicalAgentPath(agentPath ?? name);
  const def = await getAgentDef(projectName, target);
  if (def === null) return; // 不存在也算成功
  if (def.locked) throw new Error(`Agent "${name}" is locked (locked=true) and cannot be deleted. Use tools:[] to soft-disable instead.`);
  await retireAgentDefSelf(projectName, target);
}