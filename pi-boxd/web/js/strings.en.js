// 票 #732（父 spec #731）：English 字典骨架。
// 一个大扁平对象（点分 key 命名空间），不分模块拆文件（AC-2）。
// 骨架期只收样板迁移用到的 key（AC-5）；全量迁移在后续票（#733）补。
// 约束：key 集合必须与 strings.zh.js 完全相等；值非空、不含 TODO 占位（有测试断言）。

export const STRINGS_EN = {
  // ── 会话视图头（AC-5 样板）──
  "view.compact": "Compact",
  "view.compactBusy": "Compacting…",
  "view.compactSuggest": "Compact (suggested)",
  "view.prompt": "Prompt",
  "view.stop": "Stop",
  // ── 空态文案（AC-5 样板）──
  "tree.noProjects": "(No projects yet. Click \"+ New Project\" at the top right.)",
  // ── 带插值的文案（AC-5 样板）──
  "session.sourceSubagentPath": "Dispatched by parent {path} (session #{id})",
  "session.sourceSubagentAssistant": "Dispatched by assistant session #{id}",
  // ── 系统设置「界面语言」入口（AC-4）──
  "settings.language": "Interface language",
  // 语言名称本身不翻译（English / 中文 在两种 locale 下原样显示）。
  "settings.language.en": "English",
  "settings.language.zh": "中文",
};