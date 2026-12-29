// 票 #732（父 spec #731）：中文字典骨架。
// 一个大扁平对象（点分 key 命名空间），不分模块拆文件（AC-2）。
// 骨架期只收样板迁移用到的 key（AC-5）；中文文案与迁移前逐字一致。
// 约束：key 集合必须与 strings.en.js 完全相等；值非空、不含 TODO 占位（有测试断言）。

export const STRINGS_ZH = {
  // ── 会话视图头（AC-5 样板）──
  "view.compact": "压缩",
  "view.compactBusy": "压缩中…",
  "view.compactSuggest": "压缩（建议）",
  "view.prompt": "提示词",
  "view.stop": "终止",
  // ── 空态文案（AC-5 样板）──
  "tree.noProjects": "（还没有项目，点右上角 +新建项目）",
  // ── 带插值的文案（AC-5 样板）──
  "session.sourceSubagentPath": "由上级 {path}（会话 #{id}）派发",
  "session.sourceSubagentAssistant": "由助理会话 #{id} 派发",
  // ── 系统设置「界面语言」入口（AC-4）──
  "settings.language": "界面语言",
  // 语言名称本身不翻译（English / 中文 在两种 locale 下原样显示）。
  "settings.language.en": "English",
  "settings.language.zh": "中文",
};