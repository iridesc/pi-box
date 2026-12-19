# 处理过程框的高度上限与内滚由滚动容器自身承担

处理过程框（`details.agent-process`）的高度上限与内滚下沉到真正滚动的那一层——步骤列表（`.agent-process-list`）自身声明上限与 `overflow-y: auto`；不再依赖 `<details>` 祖先的布局假设（尤其是 flex 压扁子项的假设）。

（编号：main 现有最大为 0016，0017 已被开放 PR #193（并行票 #181）预定，按「取实际最大编号 +1 且避免撞号」顺延取 0018。）

## 背景

处理过程框的 DOM 层级：`section.agent-response`（回复区，`overflow: hidden`）→ `details.agent-process`（摘要行 + `div.agent-process-list`）→ 每个步骤 `details.agent-step` → `div.agent-step-content`。

旧实现把高度上限（`min(60vh, 560px)`）与内滚挂在 `<details>` 自己的 flex 布局上：`.agent-process[open]` 设为 flex column，靠把步骤列表当 flex 子项压扁（`flex: 1 1 auto; min-height: 0`）让它内部滚动。

Chrome ≥131 打破了这个假设：`<details>` 用 `::details-content` 伪元素把 summary 之外的内容包成独立盒子（关闭时 `content-visibility: hidden`）。于是 details 的 flex 子项变成「summary + `::details-content`」，`.agent-process-list` 不再是 flex 子项——它的 `flex: 1 1 auto` / `min-height: 0` 不生效，`overflow-y: auto` 也就无从产生滚动，高度只随内容增长。结果是：details 盒子停在上限处、内容继续往下长，溢出（details 的 overflow 是 visible）压住最终回复文字，最后被回复区的 `overflow: hidden` 裁掉，页面也滚不到。没有实现 `::details-content` 的浏览器上同一份代码是正常的，所以这个缺陷看起来「时好时坏」。

## 决策

- **滚动区自持上限**：高度上限与 `overflow-y: auto` 声明在滚动容器自身（`.agent-process-list`）；上限量级集中在一个 CSS 变量 `--agent-process-list-max-height: min(60vh, 560px)`，不散落魔数。
- **不依赖 `<details>` / flex 布局**：`.agent-process[open]` 不再用 flex 压扁子项限高，`<details>` 退化为普通块级容器；浏览器是否实现 `::details-content` 都不影响行为。
- **唯一滚动容器**：步骤内容 `.agent-step-content` 去掉自身的 `max-height` / `overflow` 内滚，展开的步骤随列表一起滚，不出现嵌套滚动条。
- **展开即定位且不带动外层**：展开某步骤后 `revealStepInList()` 只调 `list.scrollTop` 把该步骤送进列表可视区，不用 `scrollIntoView`（那会连带滚外层会话正文）；程序滚动期间用 `dataset.stickScroll` 标记，不会因此关掉「跟随最新步骤」模式。

## 后果

- 好：滚动能力与祖先布局解耦，跨浏览器行为一致（与是否实现 `::details-content` 无关）；步骤多时框内独立滚动、展开步骤不越界、不压住最终回复文字。
- 代价：步骤列表要多担一层高度约束（`max-height` 从 `<details>` 移到列表自身）；步骤内容放弃自身内滚，展开很长的步骤时靠列表滚动读取。

## 被否决的替代方案

- **继续依赖 details 的 flex 布局**：本 bug 的根因正是这个假设被 Chrome ≥131 打破；即便用 UA hack（如给 `::details-content` 设 `display: contents`）补救，仍是把滚动能力绑在特定浏览器的布局实现上，换一个渲染路径又会坏。否决。
- **改成非 `<details>` 结构**（`<div>` + 按钮手写折叠）：要动 DOM 层级与类名契约，改动面与回归面大；`<details>` 本身没有语义问题，问题只在「依赖它的布局假设」。本轮明确结构不动。否决。
- **用 JS 计算可视高度**：引入测量时机、resize 监听与增量重绘的竞态（会话正文是分片/增量插入的），复杂度远高于纯 CSS 可表达的 `max-height`。否决。

## 维护提示

- 不要把滚动区的 `max-height` / `overflow-y` 当冗余样式「清理」回祖先布局（`<details>` 的 flex 限高）——那是修复，不是冗余。
- 处理过程框内只允许一个滚动容器；不要再给步骤内容加回自身内滚（嵌套滚动条）。
- 回归测试 `pi-boxd/test/agent-process-scroll.test.mjs` 钉住了这些约束（CSS 静态断言 + 展开定位/跟随模式的行为断言）。