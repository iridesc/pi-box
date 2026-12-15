# AGENTS.md

工程约定与本仓库的 agent 技能配置。

## 仓库结构

- `pi-boxd/` — durable 守护进程（Node ESM），后端 + 前端静态资源
- `docs/ARCHITECTURE.md` — 架构与关键决策
- `docs/specs/` — 规格文档（功能改造前先读对应 spec）
- `workspace/`、`agent-home/` — 容器内运行时目录

## Agent skills

### Issue tracker

Issue 跟踪在 GitHub（`iridesc/pi-box` 的 GitHub Issues），用 `gh` CLI 读写。详见 `docs/agents/issue-tracker.md`。

### Triage labels

五个 canonical triage 角色沿用默认标签名（`needs-triage` / `needs-info` / `ready-for-agent` / `ready-for-human` / `wontfix`）。详见 `docs/agents/triage-labels.md`。

### Domain docs

单上下文布局：根目录 `GLOSSARY.md` + `docs/adr/`。详见 `docs/agents/domain.md`。
