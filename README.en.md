# pi-box: Persistent Multi-Agent Console

[中文](README.md) · [日本語](README.ja.md)

Bringing "multi-project, multi-level Agents, persistent sessions" together in one self-hostable web console:
**pi-box is for people who want to run a multi-agent workbench on their own machine** — the project assistant dispatches tasks to multi-level direct
Agents, and sessions, scheduled tasks and configuration are restored as-is after a container restart, with no dependency on any cloud service.

[![build](https://github.com/iridesc/pi-box/actions/workflows/build.yml/badge.svg)](https://github.com/iridesc/pi-box/actions/workflows/build.yml)

`Image ghcr.io/iridesc/pi-box:latest` · `Runtime Podman / Docker` · `Storage SQLite (self-hosted)`

## Capability Map

Built on **pi-durable** (a durable execution kernel): all state becomes **visible externally only after commit**; if the process crashes mid-run, it can **resume from the last checkpoint on restart**, and sessions, scheduled tasks and configuration are **restored as-is** after a container restart.

**Multi-project & Skill**

- Multi-project: one project per directory under `/workspace`, with data and Agents fully isolated between projects;
- Skill: on-demand specialized instructions — only the name and path are registered, and the body is read only when the model decides it matches, so it takes up no context.

**Stability & Persistence**

- Sessions, dispatches and tasks all land in Durable SQLite (`pi-durable`): visible externally only after commit, and a mid-run process crash can be picked up on restart (unfinished model requests are retried as failures);
- Sessions / scheduled tasks / configuration are restored as-is after a container restart, and `harness.resume()` continues the persistent tasks left over from the last run;
- Scheduled tasks support `abandonOnRestart`: interrupted at restart and not re-run, so commands with side effects are never executed twice;
- Session-level fault isolation: a problematic session is degraded and quarantined without dragging down other sessions, with automatic retry and a watchdog as the backstop (a stuck tool is judged failed and its concurrency slot is released).

**Multi-level Agents & Inheritance**

- Project assistant + multi-level direct Agents (the hierarchy is determined by the Agent path); the hierarchy and definitions live in the durable database, and every edit keeps a revision that can be rolled back;
- Heredity prompt: inherited along the Agent tree "outside → inside" (system → project root → ancestor chain → self); a change in one place applies to the whole subtree, invisible to sibling branches and ancestors — this is an inheritance chain, not a copy of prompts;
- Dispatch session mode (`sessionMode`): reuse / create-new is controllable, and the `!` suffix is a mandatory declaration (a conflict is an immediate error);
- Sub-agent forking: multi-session, avoiding name clashes, recursive termination (`abort_conversation` terminates in post-order of the session tree).

**MCP (client + server + management)**

- As an MCP client: any stdio / Streamable HTTP MCP server is attached per server, `mcps` / `mcpTools` are narrowed per role, with server-level / per-tool output caps; unreachable servers are visible and self-healing;
- As an MCP server: the `/mcp` endpoint (Streamable HTTP) + "🔑 MCP Token" management (plaintext appears only once; only the sha256 is stored), with call audits written to `mcp-audit.log`;
- Your own Agents can connect in-process directly to your own MCP (`url: "internal://pi-box"` — no handshake, no token check);
- The platform itself can also be managed via MCP: list projects, list sessions / read sessions, send messages, list scheduled tasks, list reports / read reports, active session tree, session tree, terminate sessions — 10 tools in total.

**Models & Context**

- Two layers — providers and models: built-in sources such as OpenAI / Anthropic / Gemini plus self-hosted sources such as Ollama / vLLM, with model-level capabilities (reasoning / images / context / output caps), and API keys can reference secrets via `$ENV`;
- Per-model concurrency cap + FIFO queueing + concurrency budget;
- Automatic compaction (on by default: threshold 90 / background start 80 / keep ratio 30), with the kept amount computed as a fraction of the model window;
- Thinking level (`off … max`, model-level default + Agent-level override);
- Provider-level retry (exponential backoff + jitter);
- Steering queue and merged steering, plus context-usage visualization.

**Scheduled Tasks**

- cron / interval / daily / weekdays / weekly / monthly / one-shot; pure command / pure model / command + model combinations, with no dependency on Linux cron; run lock, skip exit codes, concurrency policy skip / queue.

**Reports & Files**

- Report groups + public reports (`report_publish`; content can be a file path inside the project; public links need no login + private links);
- File browsing: directory listing / text + code preview / Markdown rendering / inline images, PDF, audio and video / upload & download / Range-drag seeking, with the file tree expanded inline in the left column;
- Session attachments land in `.pi-box/uploads/`;
- Large-image handling: tall images are split into chunks with 15% overlap / proportionally scaled, with the side-length threshold 1568 configurable.

**Service Proxy**

- Service proxy: after an Agent starts a local HTTP service, it calls `proxy_route` to request a `/proxy/<token>` route; users can open it in the browser as soon as they have the link. Leased (5 minutes by default), actively releasable, with an optional custom path + Basic username/password; `proxy_list` lists the routes still valid for the session.

**Operations & UI**

- Online backup of the session database (🧰 System maintenance → 💾 Backup, without interrupting the service), log / database retention policies, unified maintenance time points and maintenance windows;
- Session tree + active-session popover + unread / completion notifications;
- Login page + server-side session cookie authentication, branding customization (tab title / icon), and an "About" dialog in the header (version commit sha).

![Main UI: project tree + session list + dispatch and backflow conversation](docs/images/01-overview.png)

![Project file browsing: file tree + code preview](docs/images/03-files-preview.png)

### Service Proxy: turn an Agent's temporary service into a shareable link

A temporary HTTP service that an Agent starts while working can be turned into a shareable
link with one call. The shortest flow is: **start the service → call `proxy_route` → get the
`url` → call `proxy_release` when done** (`proxy_list` lists the routes still valid for the
session). Two forms: a random token needs no cookie authentication — anyone with the link can
access it; a custom path with HTTP Basic requires a strong password and buys a longer lease.
The lease is 5 minutes by default; random tokens are capped at 1 hour and custom paths at
7 days; they expire automatically, can be released actively, and are reclaimed when the
session ends. The forwarding prefix is fixed at `/proxy/` and only forwards to `127.0.0.1`;
WebSocket is not supported; pi-box cookie authentication is exempted only for the `/proxy/`
prefix. A full external URL requires `PI_BOX_PUBLIC_URL` to be set (otherwise only the path
is returned — no guessing of a public address).

## Quick Start in 3 Steps

> You need your own model API key (pi-box ships no models and does not promise zero configuration).

1. **Copy the env file**:

   ```bash
   cp .env.example .env
   ```

2. **Build and start** (Podman or Docker both work):

   ```bash
   podman compose up -d --build   # or docker compose up -d --build
   ```

3. **Open the console**: visit <http://127.0.0.1:8790>, enter your model provider,
   model and API key in the system settings, and you can start chatting and dispatching.

For production, pulling the published image `ghcr.io/iridesc/pi-box:latest` is recommended; see
[Model Configuration · Production Deployment](docs/guide/model-providers.md).

## Relationships & Data-on-Disk Overview

```mermaid
flowchart TD
  P["项目目录（/workspace 下）"] --> A["项目助理（durable 数据库中的 Agent 定义）"]
  A -->|subagent 派发| G["直属 Agent（durable 数据库中的 Agent 定义）"]
  G -->|可再派发| C["更深层 Agent（durable 数据库中的 Agent 定义）"]
  A --> S["会话（Durable SQLite）"]
  G --> S
  T["项目定时任务（durable 文档）"] -->|到点提交| A
  P --> F["项目文件 / 项目 Skill"]
  D[("agent-home/.pi-boxd")] -.持久化.-> S
```

The full history of sessions and tasks lives in the SQLite database under `agent-home/.pi-boxd`; in production you only need to back up
the two directories `workspace/` and `agent-home/` (see [Operations](docs/guide/operations.md)).

## Environment Variables (Authentication)

- `PI_BOX_AUTH_USERNAME` / `PI_BOX_AUTH_PASSWORD`: console credentials; when the password is empty, authentication is off (no login page appears and requests pass straight through).
- `PI_BOX_COOKIE_SECURE`: when set to `1` / `true`, adds the `Secure` attribute to the session cookie (`pisid`) issued at login; **not set by default**, to ease local debugging over `http://127.0.0.1`.

See [Operations · Environment Variables](docs/guide/operations.md) for the full variable list.

## Security Recommendations

- Authentication has moved from the HTTP Basic prompt to a **login page + server-side session cookie**: visiting the console while logged out redirects to `/login`, the logged-in state is carried by the `pisid` cookie (30-day sliding TTL), and a logout entry is provided in the page.
- Public reports at `/r/<slug>/...` remain **reachable anonymously** (anyone with the link can view them); confirm the content is safe to expose before publishing a public group.
- The `/proxy/` proxy-route prefix is **reachable anonymously** just like `/r/*` (anyone with the link can access it); confirm the content is safe to expose before publishing. Custom-path proxy routes use HTTP Basic (username + password).
- **Do not expose local direct access to the public internet**: over http, credentials and session cookies are transmitted in plaintext; if you must serve externally via an HTTPS reverse proxy, set `PI_BOX_COOKIE_SECURE=1`.

## Documentation Index

Manual documents are currently in Chinese.

All manuals have been organized by topic under `docs/guide/`; see **[docs/README.md](docs/README.md)** for the entry index:

- [Quick Start (architecture & launch)](docs/guide/quickstart.md) · [Model Configuration](docs/guide/model-providers.md) · [MCP & External Services](docs/guide/mcp.md)
- [Projects & Agents](docs/guide/projects-agents.md) · [Skill Management](docs/guide/skills.md) · [Project Scheduled Tasks](docs/guide/schedules.md)
- [Project File Browsing](docs/guide/file-browser.md) · [Meta Project](docs/guide/meta-project.md) · [System Maintenance](docs/guide/data-cleanup.md)
- [Operations (backup / environment variables / security)](docs/guide/operations.md) · [Large-image Handling](docs/guide/image-handling.md) · [Branding Customization](docs/guide/branding.md) · [UI Component Guidelines](docs/guide/ui-components.md)

Interface tour:

![Assistant configuration · direct Agents](docs/images/04-assistant-agents.png)

![System settings · model sources](docs/images/05-models.png)

![A direct Agent's own session](docs/images/02-subagent.png)

## Developers / Contributors

- [Architecture docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- [Changelog docs/CHANGELOG.md](docs/CHANGELOG.md)
- [Architecture Decision Records docs/adr/](docs/adr/) (32 records, including data-directory access policy, Agent hierarchy, etc.)

For local development and verification, use the supported isolated entry point `node scripts/dev-sandbox.mjs`;
see [Operations · Isolated Instances](docs/guide/operations.md) for details.