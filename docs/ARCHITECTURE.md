# obsidian-inbox 架构与设计文档

本文档描述 **obsidian-inbox** 的系统架构、安全边界、模块设计、接口契约、部署形态与关键架构决策。文档自成一体，不依赖翻阅其他文档即可理解系统全貌与设计意图。

---

## 1. 背景与目标

个人的 Obsidian 编程知识库托管在 GitHub（如 `tiaot33/programming`），日常在个人电脑上通过 `obsidian-git` 插件同步。在手机或公司电脑上不便部署完整知识库，也不希望向外部入口直接授予整仓任意写权限（容易写错目录、破坏 Frontmatter 格式或误改核心知识笔记）。

**obsidian-inbox** 是一个运行在自有 VPS 上的无状态受控收件箱服务：它将**确定性护栏**（路径白名单、文件名清洗、YAML/Markdown 契约、SSRF 防护、同日 URL 幂等防重）固化在服务端，同时通过 **Streamable HTTP MCP**（含服务端初始 `instructions`）向 AI Agent 开放网页预检（`extract_url`）、受控收件箱只读（`get_daily`、`list_recent_inbox`）与正文透传（`add_clipping` 的 `markdown` 参数），把长尾站点获取、去噪、一句话摘要与外文翻译交给最擅长灵活判断的 AI 完成。

---

## 2. 利益相关方与关注点

本文档从以下 5 类利益相关方的问题出发，后续各视图逐一回应这些关注点：

| 编号 | 利益相关方 | 关注点（要回答的问题） | 回应视图 / 章节 |
| --- | --- | --- | --- |
| **C1** | 日常使用者（手机 / 公司电脑） | 从外部写入会不会搞乱知识库目录、覆盖已有笔记、或破坏 Obsidian Linter / 每周队列规则？ | 视图 1、视图 4、ADR-3 |
| **C2** | 日常使用者（多端协作） | 白天在外部追加每日记录、晚上在本地 Obsidian 编辑，会不会丢失内容或频繁冲突？ | 视图 3、视图 5、ADR-5 |
| **C3** | 客户端与 AI Agent 集成者 | HTTP 和 MCP 分别怎么调用？每个工具的入参类型、取值范围、响应和错误码是什么？ | 视图 1、视图 4、ADR-2 |
| **C4** | 运维者（VPS） | 服务怎么部署？需要什么最小权限凭据？依赖的外部服务（GitHub / 目标网页）故障时会怎样？ | 视图 5、ADR-1 |
| **C5** | 未来维护者（后续迭代） | 模块如何划分与依赖？如果要修改笔记模板、新增第 4 类受控工具，要改动哪些地方？ | 视图 2、第 8 节 |
| **C6** | 安全视角 / 对抗方（未授权访问） | 外部未授权调用方拿到服务地址后，能否越权写入、删除文件或读取仓库内容？ | 视图 1、视图 4、ADR-3 |
| **C7** | 安全视角 / 对抗方（恶意 URL / 重定向） | 剪藏工具只接收 URL，恶意链接能否借服务端探测 VPS 内网（SSRF）、耗尽内存，或把登录墙/报错页写入仓库？ | 视图 3、视图 4、ADR-4 |

---

## 3. 视图 1：系统上下文视图（回应 C1、C3、C6）

本视图界定 `obsidian-inbox` 的系统边界、外部参与者、外部依赖系统以及凭据隔离关系。

```mermaid
flowchart LR
    subgraph Clients["外部调用端（仅持有 API_TOKEN）"]
        Mobile["手机端\n(iOS 快捷指令 / 移动端 AI)"]
        WorkPC["公司电脑\n(curl / 浏览器脚本 / MCP 客户端)"]
    end

    Proxy["VPS 反向代理\n(Caddy / Nginx)\nTLS 终结与公网入口"]

    subgraph System["obsidian-inbox 服务（无状态 Node.js 容器）"]
        Inbox["obsidian-inbox\n固定 3 工具写入服务\n持有 API_TOKEN 与单仓 PAT"]
    end

    GitHub["GitHub Contents API\n(api.github.com)\n目标仓库: tiaot33/programming"]
    Web["公网目标网页\n(仅 http/https 公网地址)"]
    LocalObsidian["个人电脑 Obsidian\n(obsidian-git 自动拉取/推送)"]

    Mobile -->|"HTTPS POST /api/* 或 /mcp\nBearer API_TOKEN"| Proxy
    WorkPC -->|"HTTPS POST /api/* 或 /mcp\nBearer API_TOKEN"| Proxy
    Proxy -->|"HTTP 127.0.0.1:3000\n转发请求"| Inbox

    Inbox -->|"HTTPS GET/PUT Contents API\nFine-grained PAT (单仓 Contents R/W)"| GitHub
    Inbox -->|"HTTPS GET (限公网 IP、防重定向穿透)\n仅剪藏时抓取 HTML"| Web
    LocalObsidian <-->|"Git Pull / Push\n(本地个人电脑同步)"| GitHub
```

**图例（上下文图）**
- 实线箭头：主动发起的网络请求，标签标明协议、路径/动作与凭据类型。
- 双向箭头：个人电脑 Obsidian 与 GitHub 之间的常规双向 Git 同步（不经过本服务）。
- 边界与凭据隔离：外部调用端只接触 `API_TOKEN`，永远不接触 `GITHUB_TOKEN`；本服务本身不存任何持久化业务数据，GitHub 仓库是唯一真相源。

---

## 4. 视图 2：模块分解与依赖视图（回应 C5）

本视图处于**单服务内部模块级**，展示 `obsidian-inbox` 内部的职责划分与单向依赖关系（无循环依赖）。

```mermaid
flowchart TD
    Entry["Entrypoint (src/index.ts)\n进程启动、依赖装配、优雅退出"]
    Config["Config (src/config.ts)\n读取并校验环境变量与 .env"]
    Server["HTTP Server (src/server.ts)\n路由分发、Bearer 鉴权、JSON 体限流、错误映射"]
    Mcp["MCP Adapter (src/mcp.ts)\n注册 3 个固定 MCP 工具并转发调用"]
    Tools["InboxService (src/tools.ts)\n业务编排、Zod 校验、每日记录并发重试"]
    Formatter["Formatter (src/formatter.ts)\n纯函数：时区日期、文件名清洗、YAML 与模板渲染"]
    Clipper["Clipper (src/clipper.ts)\nSSRF 防护、受限抓取、Defuddle 正文提取与质量门禁"]
    Store["GitHubVaultStore (src/github.ts)\n路径白名单锁死、GitHub Contents API 读写、唯一命名"]
    Errors["Errors (src/errors.ts)\n统一业务异常 AppError (statusCode, code, message)"]

    Entry -->|"加载配置"| Config
    Entry -->|"装配依赖并启动"| Server
    Entry -->|"实例化"| Store
    Entry -->|"实例化"| Tools

    Server -->|"按请求创建无状态 MCP 实例"| Mcp
    Server -->|"调用业务方法 (/api/*)"| Tools
    Mcp -->|"调用同一套业务方法"| Tools

    Tools -->|"生成路径与 Markdown"| Formatter
    Tools -->|"抓取并提取网页"| Clipper
    Tools -->|"读写受控路径"| Store

    Server -.->|"捕获并映射 HTTP 状态码"| Errors
    Mcp -.->|"格式化为 MCP isError 响应"| Errors
    Tools -.->|"抛出校验/冲突异常"| Errors
    Formatter -.->|"抛出格式异常"| Errors
    Clipper -.->|"抛出 SSRF/抓取/质量异常"| Errors
    Store -.->|"抛出越界/重名/上游异常"| Errors
```

**图例（模块分解与依赖图）**
- 实线箭头：直接调用/组合依赖（从上到下严格单向）。
- 虚线箭头：对统一异常类型 `AppError` 的共享依赖。

### 模块职责与变更影响范围

| 模块编号 | 模块与源码路径 | 核心职责 | 常见变更点 |
| --- | --- | --- | --- |
| **M1** | Entrypoint（`src/index.ts`） | 装配配置、存储、服务与 HTTP 监听；处理 `SIGINT`/`SIGTERM` | 几乎不变 |
| **M2** | Config（`src/config.ts`） | 加载 `.env`（存在时）与环境变量，启动期快速失败校验 | 新增配置项时改动 |
| **M3** | HTTP Server（`src/server.ts`） | `node:http` 路由、SHA-256 + `timingSafeEqual` Bearer 鉴权、256 KB 请求体上限、按请求创建无状态 MCP Transport | 新增 HTTP 路由或鉴权策略时改动 |
| **M4** | MCP Adapter（`src/mcp.ts`） | 通过 `@modelcontextprotocol/sdk` 注册 `add_fleeting`、`append_daily`、`add_clipping` | 新增/调整 MCP 工具定义时改动 |
| **M5** | InboxService（`src/tools.ts`） | 统一 Zod 入参校验、编排抓取/格式化/落盘、处理每日记录 409 重试（最多 3 次） | 调整业务流程或新增第 4 类工具时改动 |
| **M6** | Formatter（`src/formatter.ts`） | 纯函数（无 IO）：按配置时区算日期、清洗文件名、渲染三类笔记 Frontmatter 与安全追加 `## 工作记录` | 调整知识库模板、字段或落点规则时改动 |
| **M7** | Clipper（`src/clipper.ts`） | URL 协议/凭据/DNS/IPv4/IPv6 私有段校验、优先调用 Web 版 `defuddle.md` 提取，失败自动回退本地建连锁 IP（防 DNS Rebinding）+ 最多 5 跳重定向 + 5 MB/超时抓取 + npm `defuddle/node` 解析与最短长度校验 | 调整抓取策略、阈值或解析器时改动 |
| **M8** | GitHubVaultStore（`src/github.ts`） | `assertAllowedVaultPath` 存储层白名单锁死、`getFile` / `createFile` / `updateFile` / `createUniqueFile`（最多 20 次后缀递增） | 更换存储后端或放开新白名单目录时改动 |
| **M9** | Errors（`src/errors.ts`） | 定义 `AppError`，统一携带 HTTP 状态码、稳定错误码和说明 | 几乎不变 |

> **关键设计不变量**：白名单校验 `assertAllowedVaultPath` 位于最底层的 `M8 GitHubVaultStore`，意味着即便上层 `M5` 或 `M6` 出现缺陷，也不可能越界写入 `30-知识库/`、`Templates/`、`Categories/`、`_meta/` 或仓库根目录。

---

## 5. 视图 3：关键场景交互视图（回应 C2、C7）

本视图展示风险最高的两个场景：每日记录并发追加（防覆盖）与网页剪藏（防 SSRF 和垃圾页入库）。

### 5.1 场景 A：每日记录追加与并发冲突重试（`append_daily`）

```mermaid
sequenceDiagram
    autonumber
    participant Client as 外部调用端 (HTTP / MCP)
    participant Server as Server / MCP Adapter
    participant Service as InboxService (tools.ts)
    participant Fmt as Formatter (formatter.ts)
    participant Store as GitHubVaultStore (github.ts)
    participant GH as GitHub Contents API

    Client->>Server: POST /api/daily 或 tools/call(append_daily)
    Server->>Server: 校验 Bearer API_TOKEN
    Server->>Service: appendDaily({ content, date? })
    Service->>Service: Zod 校验参数

    loop 最多尝试 3 次（仅在 409 CONFLICT / FILE_ALREADY_EXISTS 时重试）
        Service->>Store: getFile("01-每日/YYYY/MM/YYYY-MM-DD.md")
        Store->>Store: assertAllowedVaultPath()
        Store->>GH: GET /contents/...?ref=main
        alt 当天文件不存在 (404)
            GH-->>Store: 404 Not Found
            Store-->>Service: null
            Service->>Fmt: createDailyNote(content, date, now)
            Fmt-->>Service: 标准每日模板 Markdown
            Service->>Store: createFile(path, markdown) [不带 sha]
            Store->>GH: PUT /contents/...
            GH-->>Store: 201 Created (或并发竞争 422 -> 重试)
        else 当天文件已存在 (200)
            GH-->>Store: 200 OK (content, sha)
            Store-->>Service: VaultFile { content, sha }
            Service->>Fmt: appendToDailyNote(existing, content, now)
            Note over Fmt: 只在 "## 工作记录" 区块末尾追加 "- ..."\n若仅有模板空 "- " 则替换\n更新 frontmatter modified_at
            Fmt-->>Service: 更新后的 Markdown
            Service->>Store: updateFile(path, updated, sha)
            Store->>GH: PUT /contents/... (携带 sha 乐观锁)
            GH-->>Store: 200 OK (若 sha 过期返回 409 -> 下一轮重读合并)
        end
    end

    Service-->>Server: DailyResult { action, path, date, commitSha }
    Server-->>Client: 201 Created / 200 OK (或 MCP text result)
```

### 5.2 场景 B：网页剪藏安全链路（`add_clipping`）

```mermaid
sequenceDiagram
    autonumber
    participant Client as 外部调用端 (HTTP / MCP)
    participant Service as InboxService (tools.ts)
    participant Clipper as Clipper (clipper.ts)
    participant DNS as 系统 DNS / 目标站点
    participant Fmt as Formatter (formatter.ts)
    participant Store as GitHubVaultStore (github.ts)

    Client->>Service: addClipping({ url, title? })
    Service->>Clipper: clipUrl(url, { timeoutMs, minContentLength })

    loop 手动重定向跟踪（最多 5 跳）
        Clipper->>Clipper: 校验 http/https、无内嵌账密、非 localhost/.local/.internal
        Clipper->>DNS: lookup(hostname, { all: true })
        Clipper->>Clipper: 校验全部解析 IP 非私有/环回/链路本地/CGNAT/保留段
        Clipper->>DNS: GET url (redirect: manual, timeout: 15s)
        Note over Clipper: 遇 3xx 取出 Location 并重新执行完整 SSRF 校验
    end

    Clipper->>Clipper: 校验 HTTP 2xx、content-type 为 html/xhtml/text、体积 <= 5 MB
    Clipper->>Clipper: Defuddle(html, finalUrl, { markdown: true, useAsync: false })
    Clipper->>Clipper: 门禁校验 markdown.length >= CLIP_MIN_LENGTH (默认 80)
    Note over Clipper: 任意门禁不通过即抛出 400/422/502，终止且不写仓库

    Clipper-->>Service: ClippedArticle { url, title, author, published, description, markdown }
    Service->>Fmt: formatClippingNote(...)
    Note over Fmt: 清洗文件名、剥离 ".."\n生成 Frontmatter (topics 故意留空进每周队列)
    Fmt-->>Service: { path, markdown, title }
    Service->>Store: createUniqueFile("Clippings/YYYY-MM-DD/<标题>.md", markdown)
    Note over Store: 422 重名自动尝试 -2 .. -20，绝不覆盖
    Store-->>Service: WriteResult { path, commitSha, htmlUrl }
    Service-->>Client: 201 Created / ClippingResult
```

---

## 6. 视图 4：数据落点与接口契约视图（回应 C1、C3、C6、C7）

### 6.1 持久化数据契约（GitHub 仓库中的 Markdown 规范）

所有写入均遵循目标 Obsidian 知识库的格式约束：**无 YAML `#` 注释**、空标量写成 `key:`、内部链接统一带双引号 `"[[文件名]]"`、时间统一 `YYYY-MM-DDTHH:mm`（默认 `Asia/Shanghai`）、文件结尾单个换行符。各字段详细取值规则与生成的完整 Markdown 文件示例见 [FILE_FORMATS.md](./FILE_FORMATS.md)。

| 数据实体 | 白名单正则（由 `github.ts` 强制执行） | 写入模式 | 固定 Frontmatter 与正文约定 | 与知识库工作流的衔接 |
| --- | --- | --- | --- | --- |
| **D1 闪念** | `^01-每日/zk/\d{4}-\d{2}-\d{2} \d{4}(?:-\d+)?\.md$` | 只新建（重名补 `-2`..`-20`） | `categories: ["[[闪念]]"]`、`tags: []`、`aliases: []`、`title`、`description:`、`parent:`、`topics:`、`created_at`、`modified_at`；正文为原始输入 | 自动出现在 `Categories/闪念` Base 中，隔一两天快速扫一遍 |
| **D2 每日记录** | `^01-每日/\d{4}/\d{2}/\d{4}-\d{2}-\d{2}\.md$` | 不存在则新建；存在则仅向 `## 工作记录` 追加 | `tags: [daily]`、`title: "YYYY/MM/YYYY-MM-DD"`、`created_at`、`modified_at`；正文含 `## 工作记录` 与 `## 笔记` + `![[日期索引.base]]` | 与 Obsidian 每日笔记插件完全同路径同格式，每周回顾提炼排错与决策 |
| **D3 剪藏** | `^Clippings/\d{4}-\d{2}-\d{2}/[^/\\]+\.md$`（且禁止隐藏文件与 `..`） | 只新建（重名补 `-2`..`-20`） | `title`、`url`、`author`（按逗号拆为 `"[[作者]]"`）、`published`（`YYYY-MM-DD`）、`description`、`categories: ["[[Clippings]]"]`、`topics:`（留空）、`parent:`、`created_at`、`modified_at`、`tags: []` | 因 `topics:` 故意留空，自动出现在 `Categories/Bases/每周队列.base` 等待补主题 |

### 6.2 对外接口契约

#### 公共约束
- **鉴权**：除 `GET /health` 外，全部请求必须携带 `Authorization: Bearer <API_TOKEN>`；使用 SHA-256 + `timingSafeEqual` 校验，失败返回 `401 Unauthorized`（`code: UNAUTHORIZED`）。
- **请求体限制**：所有 JSON 请求体上限 `256 KB`，超限返回 `413 PAYLOAD_TOO_LARGE`；空体或非法 JSON 返回 `400`。
- **HTTP 响应格式**：
  - 成功：`{ "ok": true, ...result }`
  - 失败：`{ "ok": false, "error": { "code": "<ERROR_CODE>", "message": "<说明>" } }`
- **MCP 协议入口**：
  - `POST /mcp`：无状态 Streamable HTTP（`sessionIdGenerator: undefined`），每次请求独立实例化 `McpServer` + Transport，响应关闭时销毁；工具出错时返回 `isError: true` 与 `[<ERROR_CODE>] <message>`。
  - `GET /mcp`、`DELETE /mcp`：返回 `405 Method Not Allowed`（JSON-RPC 错误 `-32000`）。

#### 固定端点与工具一览

| 编号 | HTTP 端点 / MCP 工具 | 入参字段与约束 | 成功响应 | 主要异常码 |
| --- | --- | --- | --- | --- |
| **I0** | `GET /health`（无 MCP） | 无（免鉴权） | `200` `{ "ok": true }` | — |
| **I1** | `POST /api/fleeting` / `add_fleeting` | `content`: 必填 `1..20000`；可选 `title` (`<=200`)、`description` (`<=500`)、`tags` (`string[]`) | `201` `{ action: "created", path, title, commitSha?, htmlUrl? }` | `400 VALIDATION_ERROR`、`409 FILE_ALREADY_EXISTS`、`502 GITHUB_WRITE_ERROR` |
| **I2** | `GET /api/daily` / `get_daily` | `date`: 可选 `YYYY-MM-DD`（默认配置时区当天） | `200` `{ exists, date, path, content, htmlUrl? }` | `400 INVALID_DATE`、`502 GITHUB_READ_ERROR` |
| **I3** | `POST /api/daily` / `append_daily` | `content`: 必填 `1..10000`（多行与 2 空格子项拆分为 `- ...`）；`date`: 可选 `YYYY-MM-DD` | `201`（新建）或 `200`（追加）`{ action: "created" \| "appended", path, date, commitSha?, htmlUrl? }` | `400 VALIDATION_ERROR` / `INVALID_DATE`、`409 CONFLICT`、`502 GITHUB_READ_ERROR` / `GITHUB_WRITE_ERROR` |
| **I4** | `POST /api/extract` / `extract_url` | `url`: 必填公网 `http(s)` URL 或含链接分享文案（自动剥离追踪参数，不写库） | `200` `{ url, title, author?, published?, description?, markdown, wordCount }` | `400 INVALID_URL` / `DISALLOWED_URL`、`422` 抓取质量门禁、`502 FETCH_FAILED` |
| **I5** | `POST /api/clipping` / `add_clipping` | `url`: 必填 URL 或分享文案；可选 `title`、`markdown`（`<=300000`，传入则跳过服务端抓取）、`author`、`published`、`description`、`tags`（`topics` 服务端强制留空） | `201`（新建）或 `200`（同日同 URL 幂等命中）`{ action: "created" \| "existing", path, title, url, wordCount, commitSha?, htmlUrl? }` | 同 `I4`（未传 `markdown` 时）或 `502 GITHUB_WRITE_ERROR` |
| **I6** | `GET /api/recent` / `list_recent_inbox` | 可选 `type` (`all\|fleeting\|clippings\|daily`)、`limit` (`1..30`)、`readPath`（仅限白名单收件箱路径） | `200` `{ items, file? }` | `400 INVALID_PATH`、`403 PATH_NOT_ALLOWED`、`502 GITHUB_READ_ERROR` |

---

## 7. 视图 5：部署与故障边界视图（回应 C2、C4）

### 7.1 VPS 生产部署图

```mermaid
flowchart TB
    Internet["公网客户端\n(手机 / 公司电脑)"]

    subgraph VPS["自有 VPS（Linux）"]
        RP["反向代理 (Caddy / Nginx)\n监听 :443 (HTTPS)\n终止 TLS、可选限流"]

        subgraph Docker["Docker Compose (docker-compose.yml)"]
            Container["容器: obsidian-inbox\n基础镜像: node:24-alpine (非 root 用户 node)\n容器内监听: 0.0.0.0:3000 / 宿主机映射: 127.0.0.1:3000\n运行模块: M1~M9 全量单进程"]
            EnvFile[".env 文件（仅宿主机保存，不入库）\nAPI_TOKEN / GITHUB_TOKEN / 仓库与阈值配置"]
        end
    end

    GH["GitHub API\n(api.github.com:443)"]
    Targets["公网目标网站\n(:80 / :443)"]

    Internet -->|"HTTPS :443"| RP
    RP -->|"HTTP 127.0.0.1:3000"| Container
    EnvFile -.->|"env_file 注入环境变量"| Container
    Container -->|"HTTPS 出站"| GH
    Container -->|"HTTPS/HTTP 出站（仅公网 IP）"| Targets
```

**图例与视图对应关系**
- 容器 `obsidian-inbox` 通过多阶段 `Dockerfile` 构建（`builder` 编译 TypeScript，`runner` 仅装生产依赖并以 `USER node` 运行），承载视图 2 中的全部模块 `M1`～`M9`。
- 端口仅绑定 `127.0.0.1:3000`，避免绕过反向代理直接暴露明文 HTTP；容器内置 30 秒一次的 `GET /health` 健康检查与 `restart: unless-stopped` 策略。

### 7.2 环境变量与最小权限配置

| 变量名 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `API_TOKEN` | 是 | — | 外部调用 Bearer Token，建议 32 字节以上随机串 |
| `GITHUB_TOKEN` | 是 | — | GitHub Fine-grained PAT，仅授予目标单仓 `Contents: Read and write` |
| `GITHUB_OWNER` / `GITHUB_REPO` | 是 | — | 目标知识库仓库坐标（如 `tiaot33` / `programming`） |
| `GITHUB_BRANCH` | 否 | `main` | 写入分支 |
| `HOST` / `PORT` | 否 | `0.0.0.0` / `3000` | 容器内监听地址与端口 |
| `TIMEZONE` | 否 | `Asia/Shanghai` | 生成文件名与 `created_at`/`modified_at` 的时区 |
| `CLIP_TIMEOUT_MS` | 否 | `15000` | 单次网页剪藏总超时（含重定向与正文读取，毫秒） |
| `CLIP_MIN_LENGTH` | 否 | `80` | Defuddle 提取 Markdown 最短有效字符数 |

### 7.3 故障模式与应对

| 故障场景 | 系统表现 | 数据完整性影响 | 恢复方式 |
| --- | --- | --- | --- |
| GitHub API 不可达或 PAT 过期 | 返回 `502 GITHUB_READ_ERROR` / `GITHUB_WRITE_ERROR` | 无脏数据写入 | 恢复网络或轮换 `.env` 中的 `GITHUB_TOKEN` 后重启容器 |
| 目标网页需登录 / 反爬 / 超时 / 返回二进制 | 返回 `422` 或 `502`，明确告知原因 | 拒绝写入，不污染 `Clippings/` | 改在有登录态的浏览器端用 Obsidian Web Clipper 剪藏 |
| 两个外部请求同时追加同一天每日记录 | GitHub 返回 `409`，`InboxService` 自动重读最新 `sha` 并合并（最多 3 次） | 两条记录均保留，不互相覆盖 | 自动恢复；极端并发超过 3 次返回 `409`，客户端重试即可 |
| 外部追加今日记录时，个人电脑本地未 pull 且同时改了同一天日记 | GitHub 正常写入；个人电脑下次同步时仅该日文件出现一次 Git 合并冲突 | 闪念与剪藏因独立文件永不冲突；每日记录内容均保存在两侧 commit 中不丢失 | 在 `obsidian-git` 中将 `autoPullInterval` 设为 `10`（分钟）以大幅降低撞车窗口 |
| VPS 容器崩溃或主机重启 | Docker `restart: unless-stopped` 自动拉起；无本地磁盘状态可损坏 | 零状态丢失 | 自动恢复 |

---

## 8. 架构决策记录（ADR）

### ADR-1：无状态服务 + GitHub Contents API（而非 VPS 本地 `git clone`）
- **决定**：服务端不保留本地 Git 仓库，所有读写通过 GitHub Contents API 完成。
- **回应关注点**：C4（部署简单与低运维成本）、C1（防写坏仓库）。
- **约束与假设**：写入频率属于个人低并发场景（每天数条至数十条），远低于 GitHub API 速率上限；每次写入对应一次独立 commit 可接受。
- **备选方案与取舍**：
  - *VPS 维护本地 `git clone` 并定时/按请求 `pull/commit/push`*：需要管理磁盘目录、SSH Key、锁机制，以及服务端出现 detached HEAD 或 merge conflict 时的恢复逻辑，运维复杂度远高于 API 直写，故不选。

### ADR-2：同一进程同时暴露 HTTP API 与无状态 Streamable HTTP MCP
- **决定**：`M5 InboxService` 作为唯一业务核心，由 `M3 HTTP Server` 同时挂载 `/api/*` 与无状态 `POST /mcp`（每请求新建并回收 `McpServer` 与 `StreamableHTTPServerTransport`）。
- **回应关注点**：C3（同时支持手机快捷指令/脚本与 AI 客户端）、C5（避免双份维护）。
- **约束与假设**：三个工具均为单步请求-响应型写操作，不需要服务端向客户端主动推送长连接通知或跨请求会话状态。
- **备选方案与取舍**：
  - *有状态 MCP Session（内存存 `sessionId -> transport` 映射）*：增加会话过期清理、内存泄漏和容器重启断连问题，对三个简单写入工具没有收益，故不选。
  - *拆成独立 HTTP 服务和 MCP 服务*：增加一套部署配置与同步修改成本，违背轻量原则，故不选。

### ADR-3：存储层硬编码 3 类路径白名单，禁止删除与任意覆写
- **决定**：对外不接收任何路径参数，并在最底层 `M8 GitHubVaultStore` 用正则锁死仅 3 类目录；闪念与剪藏只走不带 `sha` 的创建接口。
- **回应关注点**：C1（不搞乱仓库）、C6（纵深防御）。
- **约束与假设**：Fine-grained PAT 最小粒度只能收敛到单仓库的 `Contents` 权限，无法在 GitHub 侧限制到子目录，因此必须在服务端代码层补足目录级隔离。
- **备选方案与取舍**：
  - *暴露通用 `write_file(path, content)` 给 AI / 外部客户端*：一旦模型幻觉或调用方传错路径，可能覆写 `30-知识库/`、`Templates/` 或 `AGENTS.md`，风险不可接受，故不选。

### ADR-4：剪藏仅接收公网 URL，优先 Web 版 `defuddle.md`，本地 npm `defuddle` 兜底
- **决定**：`add_clipping` 只接收 `url`（加可选 `title`），先执行完整的 URL/DNS/IP SSRF 校验，随后优先请求托管 Web 版 `https://defuddle.md/<url>` 获取带 YAML Frontmatter 的 Markdown；若 `defuddle.md` 不可达、限流、返回非 Markdown 或正文不足阈值，则自动回退到服务端本地建连（DNS 绑定防 Rebinding + 手动重定向校验）并用 npm `defuddle/node` 提取，最终通过最短长度门禁才写入仓库。
- **回应关注点**：C1（与 Web Clipper 模板字段一致、保持 `Clippings/` 干净）、C7（防 SSRF 与资源滥用）。
- **约束与假设**：大部分外部剪藏目标是公网静态/SSR 技术博客与文档；`defuddle` 与 Obsidian Web Clipper 同源，字段映射天然一致，且在 Node.js 中不依赖浏览器内核。
- **备选方案与取舍**：
  - *引入 Playwright / Puppeteer 无头浏览器*：容器体积、内存占用和维护成本骤增，不符合轻量原则，故不选。
  - *允许任意正文透传*：调用方目前只希望丢一个链接进去，保留结构最简；待真实高频出现登录墙需求时再扩展（见第 9 节）。

### ADR-5：每日记录直接追加至既有 `01-每日/YYYY/MM/YYYY-MM-DD.md`
- **决定**：不新建额外的“外部每日收件箱”文件，直接读写 Obsidian 每日笔记路径，并用 GitHub `sha` 乐观锁 + 重试处理服务端并发。
- **回应关注点**：C1（保持知识库结构简单）、C2（与现有工作流无缝衔接）。
- **约束与假设**：用户不会在同一分钟同时在个人电脑本地和外部端改写同一天日记；个人电脑 `obsidian-git` 开启 `autoPullOnBoot` 与 `pullBeforePush`（并建议将 `autoPullInterval` 设为 `10`）。
- **备选方案与取舍**：
  - *每条外部工作日志写独立小文件，之后靠脚本合并进每日笔记*：虽彻底消灭 Git 冲突，但引入了额外目录、合并任务和阅读割裂，违反“结构越轻越好”的原则，故不选。

---

## 9. 已知限制、未决问题与演进方向

当前版本刻意保持极简，以下限制与未决事项明确记录，待实际使用中按需推进：

1. **登录态 / 反爬 / 内网网页无法抓取（已知限制）**：`add_clipping` 运行在公网 VPS 且不使用无头浏览器，对微信公众号、知乎登录墙、公司内网文档等会触发 `422` 拒写。
   - *未决决策*：若后续此类场景高频出现，可考虑给 `add_clipping` 增加可选 `content` 参数（传正文则跳过抓取）或配合浏览器侧脚本提交。
2. **暂无应用层限流与独立审计日志（已知限制）**：当前依赖前置 Caddy/Nginx 的限流与访问日志，以及 GitHub Commit 历史（提交信息均带 `inbox(fleeting|daily|clipping): ...` 前缀）作为变更审计。
3. **仅写不读（有意省略）**：当前未暴露读取今日工作日志或近期闪念的工具/接口；若后续在公司电脑或手机端产生“写入前先看今天记了什么”的强需求，可再评估增加受控只读工具（如 `read_today_daily`）。
4. **单分支直写与本地同步窗口（配置依赖）**：本服务直接向 `GITHUB_BRANCH` 提交；为降低多端撞车概率，依赖个人电脑侧 `obsidian-git` 调大自动拉取频率（目前知识库 `.obsidian/plugins/obsidian-git/data.json` 中的 `autoPullInterval` 仍为 `0`，建议调整为 `10`）。
