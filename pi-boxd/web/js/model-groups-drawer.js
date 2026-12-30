// 票 #668（父 spec #664 / ADR 0037）：系统设置「模型组」Tab。
//
// 组列表的展示与编辑（新建 / 改名 / 删除 / 拖动调序 / 增删成员）全部以
// 服务端配置为唯一事实源：每个操作立即 POST /api/settings { modelGroups }
// 保存整份列表，成功后重绘（重绘时重新拉取，不维护本地草稿副本）。
// 组内成员的不可用标红只读运行时快照（model-cooldown.js，AC-5）。

import { cooldownMark } from "./model-cooldown.js";
import { helpTip } from "./help-tip.js";
import { selectField } from "./select-field.js";
import { el } from "./snapshot.js";
import { uiAlert, uiConfirm, uiPrompt } from "./ui-dialog.js";
import { t } from "./i18n.js";

/** 当前已配置的模型键列表（`provider/modelId`，可跨提供商，AC-1）：
 *  内置来源看 enabledModels，自建来源看 models[] 定义。 */
export function configuredModelKeys(settings) {
  const out = [];
  for (const source of settings?.sources ?? []) {
    const ids = source.builtin ? (source.enabledModels ?? []) : (source.models ?? []).map((m) => m.id);
    for (const id of ids) out.push(`${source.id}/${id}`);
  }
  return out;
}

/** 成员调序纯函数（拖动落位用）：把 from 位置的成员挪到 to 位置，返回新数组。 */
export function moveMember(models, from, to) {
  const next = [...models];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

/** 组成员移除的纯数据函数：移除第 index 个成员；成员清空 → 该组从
 *  整份列表消失（与后端 normalizeModelGroups「成员清空丢整组」同口径）。 */
export function groupsWithoutMember(groups, groupId, index) {
  return groups.flatMap((g) => {
    if (g.id !== groupId) return [g];
    const models = g.models.filter((_, i) => i !== index);
    return models.length ? [{ ...g, models }] : [];
  });
}

/** 组成员调序的纯数据函数：把某组的成员替换为新顺序后的整份组列表。 */
export function groupsReplacingMembers(groups, groupId, models) {
  return groups.map((g) => (g.id === groupId ? { ...g, models } : g));
}

/** 组成员新增的纯数据函数：向某组追加一个成员后的整份组列表。 */
export function groupsAddingMember(groups, groupId, member) {
  return groups.map((g) => (g.id === groupId ? { ...g, models: [...g.models, member] } : g));
}

/** 组成员改名的纯数据函数。 */
export function groupsRenaming(groups, groupId, name) {
  return groups.map((g) => (g.id === groupId ? { ...g, name } : g));
}

/** 保存整份组列表；失败抛错（调用方就地提示，不静默吞掉）。 */
async function saveModelGroups(modelGroups) {
  const response = await fetch("/api/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ modelGroups }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || t("groups.failedToSaveTheModelGroup"));
}

/** 保存 + 整体重绘（重绘重新拉取服务端状态）；票 #751 AC-2：保存失败在所在抽屉
 *  的 .form-status.err 就地显示（status 由 renderDrawerModelGroups 创建并逐层传入）。 */
async function saveAndRerender(modelGroups, rerender, status) {
  try {
    await saveModelGroups(modelGroups);
  } catch (error) {
    status.className = "form-status err";
    status.textContent = error.message;
    return;
  }
  await rerender();
}

/** 组成员一行：拖动手柄 + 成员键 + 不可用红标（AC-3①）+ 移除按钮。
 *  拖动（dragstart → drop）调序：顺序即优先级，落位即保存。 */
function memberRow(group, member, index, groups, rerender, status) {
  const row = el("div", "model-group-member");
  row.draggable = true;
  row.appendChild(el("span", "model-group-member-handle muted", "⠿"));
  row.appendChild(el("span", "model-group-member-key", member));
  const mark = cooldownMark(member);
  if (mark) row.appendChild(mark);
  const remove = el("button", "cfg-chip-remove model-group-member-remove", "×");
  remove.type = "button";
  remove.title = t("groups.removeFromGroup");
  remove.onclick = () => saveAndRerender(groupsWithoutMember(groups, group.id, index), rerender);
  row.appendChild(remove);
  row.addEventListener("dragstart", (ev) => {
    ev.dataTransfer?.setData("text/plain", String(index));
  });
  row.addEventListener("dragover", (ev) => { ev.preventDefault(); });
  row.addEventListener("drop", (ev) => {
    ev.preventDefault();
    const from = Number(ev.dataTransfer?.getData("text/plain"));
    if (!Number.isInteger(from) || from === index) return;
    const models = moveMember(group.models, from, index);
    saveAndRerender(groupsReplacingMembers(groups, group.id, models), rerender, status);
  });
  return row;
}

/** 单个组的卡片：名称 + id + 改名/删除按钮 + 有序成员列表 + 添加成员。 */
function groupCard(group, settings, rerender, status) {
  const groups = settings.modelGroups ?? [];
  const card = el("section", "model-group-card");
  const head = el("div", "model-group-card-head");
  head.appendChild(el("span", "model-group-name", group.name || group.id));
  head.appendChild(el("span", "muted model-group-id", group.id));
  const rename = el("button", "btn-secondary model-group-rename", t("groups.rename"));
  rename.type = "button";
  rename.onclick = async () => {
    // 票 #770（AC-2）：uiPrompt 取消给 null，提交值已在 ui-dialog 内 trim 过。
    // 提问文案走 title（整行 h3）：form-row label 在弹窗里是 100px 固定窄列，装不下整句。
    const name = await uiPrompt({ title: t("groups.modelGroupName"), initialValue: group.name || "" });
    if (name === null) return;
    saveAndRerender(groupsRenaming(groups, group.id, name), rerender, status);
  };
  const remove = el("button", "btn-secondary drawer-danger model-group-delete", t("groups.deleteGroup"));
  remove.type = "button";
  remove.onclick = async () => {
    // 票 #750：AC-1 要求全部 js/*.js 不再有裸 confirm 调用，本处一并迁移（删除类 → danger）。
    if (!(await uiConfirm({ message: t("groups.deleteModelGroupNameAgentsAssistants", { name: group.name || group.id }), danger: true }))) return;
    saveAndRerender(groups.filter((g) => g !== group), rerender, status);
  };
  head.appendChild(rename);
  head.appendChild(remove);
  card.appendChild(head);

  if ((group.models ?? []).length === 0) {
    card.appendChild(el("div", "muted", t("groups.noMembersInTheGroup")));
  }
  const list = el("div", "model-group-members");
  group.models.forEach((member, index) => {
    list.appendChild(memberRow(group, member, index, groups, rerender, status));
  });
  card.appendChild(list);

  // 添加成员：从当前已配置模型里选（可跨提供商，AC-1）；已在组里的不再列出。
  const candidates = configuredModelKeys(settings).filter((key) => !group.models.includes(key));
  const addRow = el("div", "model-group-add-row");
  if (candidates.length === 0) {
    addRow.appendChild(el("span", "muted", t("groups.noConfiguredModelCanBeAdded")));
  } else {
    // 下拉一律走 select-field.js 封装（全站唯一 <select> 生成入口）。
    const select = selectField({ options: candidates.map((key) => ({ value: key, text: key })) });
    const add = el("button", "btn-secondary model-group-member-add", t("groups.addMember"));
    add.type = "button";
    add.onclick = () => {
      const key = select.value;
      if (!key) return;
      saveAndRerender(groupsAddingMember(groups, group.id, key), rerender, status);
    };
    addRow.appendChild(select);
    addRow.appendChild(add);
  }
  card.appendChild(addRow);
  return card;
}

/** 渲染「模型组」Tab 主体（settings-tabs.js 在切换到该 Tab 时调用；
 *  每次切换都重拉，红标与组列表都跟着服务端最新状态走）。 */
export async function renderDrawerModelGroups(panel) {
  panel.innerHTML = t("common.divClassDrawerLoadingLoadingDiv");
  let settings;
  try {
    const response = await fetch("/api/settings");
    settings = await response.json();
    if (!response.ok) throw new Error(settings.error || t("common.readFailed"));
  } catch (error) {
    panel.innerHTML = "";
    panel.appendChild(el("div", "drawer-section", t("groups.readFailedMessage", { message: error.message })));
    return;
  }
  const rerender = () => renderDrawerModelGroups(panel);
  panel.innerHTML = "";
  const section = el("div", "drawer-section");
  const title = el("h3", "", t("groups.modelGroups"));
  title.appendChild(helpTip(t("groups.aModelGroupIsAnOrdered")));
  section.appendChild(title);

  // 票 #751 AC-2：保存失败的 .form-status.err 就地状态位（随每次重绘重建）。
  const status = el("div", "form-status");

  const groups = settings.modelGroups ?? [];
  if (groups.length === 0) {
    section.appendChild(el("div", "muted", t("groups.noModelGroupsYetUseThe")));
  }
  for (const group of groups) {
    section.appendChild(groupCard(group, settings, rerender, status));
  }

  section.appendChild(status);

  const create = el("button", "btn-secondary model-group-create", t("groups.newModelGroup"));
  create.type = "button";
  create.onclick = async () => {
    // 票 #770（AC-3）：3 处原生 prompt 串联为 uiPrompt；取消任一环节即中止、不发请求。
    // 组 id 为空不关弹窗，由 validate 在弹窗内提示（uiPrompt 契约）。
    const id = await uiPrompt({
      title: t("groups.modelGroupIdReferencedAsGroup"),
      validate: (value) => (value ? "" : t("groups.modelGroupIdCannotBeEmpty")),
    });
    if (id === null) return;
    if (groups.some((g) => g.id === id)) {
      await uiAlert({ message: t("groups.modelGroupIdAlreadyExistsId", { id: id }) });
      return;
    }
    const candidates = configuredModelKeys(settings);
    if (candidates.length === 0) {
      await uiAlert({ message: t("groups.noConfiguredModelYetSetOne") });
      return;
    }
    // 后端归一化会丢弃成员为空的组：新组必须带首个成员才有意义。
    const first = await uiPrompt({
      title: t("groups.firstMemberPickOneFromThe", { candidates: candidates.join(" ") }),
      initialValue: candidates[0],
    });
    if (!first) return;
    if (!candidates.includes(first)) {
      await uiAlert({ message: t("groups.theMemberMustBeAConfigured", { first: first }) });
      return;
    }
    const name = await uiPrompt({ title: t("groups.modelGroupName"), initialValue: id });
    if (name === null) return;
    try {
      await saveModelGroups([...groups, { id, name, models: [first] }]);
    } catch (error) {
      // 票 #751 AC-2：保存失败就地显示在抽屉的 .form-status.err。
      status.className = "form-status err";
      status.textContent = error.message;
      return;
    }
    await rerender();
  };
  section.appendChild(create);
  panel.appendChild(section);
}
