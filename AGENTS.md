# AGENTS.md

工程约定与本仓库的 agent 技能配置。

## 仓库结构

- `pi-boxd/` — durable 守护进程（Node ESM），后端 + 前端静态资源
- `docs/ARCHITECTURE.md` — 架构与关键决策
- `docs/specs/` — 规格文档（功能改造前先读对应 spec）
- `docs/CODE-STYLE.md` — 代码风格判据（语言无关、可判定；dev/verifier 共同基线，引用格式 `CODE-STYLE:<条款>`）
- `workspace/`、`agent-home/` — 容器内运行时目录

## i18n 约定（父 spec #731）

长期约定，新代码同规则：

1. **后端错误消息一律英文**：所有 `throw new Error(...)`、HTTP 错误 JSON `{ error: "..." }`、校验消息都写死英文；不做消息码、不按语言切换，前端原样展示、不翻译（切到中文时后端错误依旧英文）。
2. **前端界面静态文案一律走字典 `t(key)`**，不硬编码中文；字典是中英各一份的大扁平对象（点分 key 命名空间），zh/en 的 key 集合必须相等（有测试断言）。
3. 术语口径见 `GLOSSARY.md` 「i18n（界面语言）」词条与「中英对照」表；模型/Agent 提示词语言、用户数据、第三方文案不在翻译范围。

## codemode 硬规则

codemode 沙箱是 QuickJS worker：**没有 `setTimeout`/`setInterval` 或任何 timer，也没有网络与文件 I/O**。这是有意设计（见 spec #379），不是遗漏，不要试图在沙箱里补。因此：

1. **禁止同步忙等**：不得在 codemode 里写 `while (Date.now() - t < ms) {}`、`for (;;);` 或任何自写 sleep / 自旋循环来等待时间或外部状态。这类循环没有中断检查点，一旦进入就无法被宿主终止，worker 线程持续空转，锁死对应 tool task 与其占用的模型并发额度（2026-12-22 事故：两条流水线停摆数小时）。
2. **等待外部状态的正确做法**（如 CI checks pending、等外部服务就绪）：
   - 首选：直接返回当前结论（如「checks 仍 pending，由后续调度再查」），交给后续调度/派发再查；
   - 或改在外部 bash 用带超时的 sleep 等待：`timeout 30 sleep 10`，随后再查一次。禁止 `sleep 60/120` 这类长硬等。
3. **全角色统一口径**：CI checks 或任何外部系统状态 pending 时，任何角色（developer / verifier / merger / 项目助理）都不得在 codemode 里轮询或等待；等待只发生在调度层（后续轮次再查）或外部 bash（带超时）。

## Agent skills

### Issue tracker

Issue 跟踪在 GitHub（`iridesc/pi-box` 的 GitHub Issues），用 `gh` CLI 读写。详见 `docs/agents/issue-tracker.md`。

### Triage labels

五个 canonical triage 角色沿用默认标签名（`needs-triage` / `needs-info` / `ready-for-agent` / `ready-for-human` / `wontfix`）。详见 `docs/agents/triage-labels.md`。

### Domain docs

单上下文布局：根目录 `GLOSSARY.md` + `docs/adr/`。详见 `docs/agents/domain.md`。
