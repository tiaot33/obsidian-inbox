# AGENTS.md

本文件为在 `obsidian-inbox` 仓库中工作的编码 Agent 提供项目上下文、架构边界、不可破坏的不变量与修改规范。

## 1. 项目定位与设计原则

`obsidian-inbox` 是一个运行在自有 VPS 上的**无状态、受控 Obsidian GitHub 知识库收件箱服务**，同一进程同时暴露 HTTP REST API（供 iOS 快捷指令/脚本调用）与无状态 Streamable HTTP MCP（供 AI Agent 调用，通过 MCP `instructions` 下发操作 SOP）。

核心设计原则：
- **职责切分**：服务端只守**确定性护栏**（路径白名单、文件名清洗、YAML Frontmatter/Markdown 格式契约、SSRF 防护、同日同 URL 幂等判重、基础网页提取）；长尾站点获取、去噪、一句话摘要与外文翻译交给 AI Agent 按 MCP `instructions` 完成（默认不做长篇总结/导读）。
- **无状态直写**：不维护本地 `git clone`，所有读写直接走 GitHub Contents API，容器以只读根文件系统（`read_only: true`）运行，代码**不得依赖本地持久化磁盘状态**。
- **极简低依赖**：优先使用 Node.js 原生能力（`node:http`、`node:test`、`node:net` `BlockList`、`node:crypto`、`process.loadEnvFile`），仅保留少量必要依赖（`@modelcontextprotocol/sdk`、`defuddle`、`linkedom`、`yaml`、`zod`）。不要引入 Web 框架（Express/Fastify 等）或无头浏览器。

## 2. 开发环境与常用命令

- **运行时**：Node.js 24+（见 `Dockerfile` 的 `node:24-alpine`），TypeScript 6（`strict: true`，`target: ES2024`，`module: NodeNext`）。
- **ESM 导入约定**：由于 `moduleResolution: NodeNext`，`src/` 与 `test/` 中所有相对路径导入**必须带 `.js` 扩展名**（例如 `import { AppError } from "./errors.js";`）。

```bash
npm run typecheck   # tsc --noEmit
npm test            # tsc && node --test dist/test/*.test.js（全部本地 mock，不访问外网/GitHub）
npm run build       # tsc -p tsconfig.build.json（仅编译 src/ 到 dist/）
npm run dev         # tsx watch src/index.ts
```

提交任何代码改动前，必须确保 `npm run typecheck` 与 `npm test` 全部通过。

## 3. 代码结构与依赖方向

模块依赖严格自上而下单向流动，禁止引入循环依赖：

```text
src/
├── index.ts       # 进程入口：加载配置、装配 Store/Service/Server、处理 SIGINT/SIGTERM 优雅退出
├── config.ts      # 读取 .env（存在时）与环境变量，启动期严格校验（端口/正整数/IANA 时区/URL）
├── server.ts      # 原生 node:http 路由、SHA-256 + timingSafeEqual Bearer 鉴权、512 KB 请求体上限、每请求独立创建/销毁的无状态 MCP Transport
├── mcp.ts         # 注册 6 个 MCP 工具（带 annotations、统一错误掩码与服务端初始 instructions），转发给 InboxService
├── tools.ts       # InboxService 业务核心（HTTP 与 MCP 共用唯一真相层）：Zod 校验、每日记录并发重试、剪藏透传/抓取分流、碰撞触发同日 URL 判重、收件箱范围列举
├── formatter.ts   # 纯函数（严禁 IO）：时区日期、文件名清洗、三类笔记渲染、## 工作记录安全追加、parseNoteFrontmatter
├── clipper.ts     # 分享文案提链、追踪参数剥离、SSRF 防护（BlockList + socket lookup 锁 IP 防 DNS Rebinding + 手动 5 跳重定向）、defuddle.md 优先 + 本地 defuddle/node 兜底
├── github.ts      # VaultStore 接口与 GitHubVaultStore：存储层路径/目录白名单锁死、GitHub Contents API 读写、唯一文件名递增（-2..-20）
└── errors.ts      # 统一业务异常 AppError(statusCode, code, message)

test/
├── formatter.test.ts              # 格式契约、文件名清洗、围栏代码块跳过、YAML 解析测试
├── github.test.ts                 # Contents API 解码、422 区分、409 重试、目录白名单测试
├── security-and-clipper.test.ts   # 白名单、URL/追踪参数清洗、SSRF、defuddle.md 回退、流控/超时测试
└── server.test.ts                 # 配置校验、HTTP 6 端点集成测试、MCP 6 工具与错误掩码测试

docs/FILE_FORMATS.md               # 三类笔记精确落点路径、Frontmatter 与完整样例
docs/ARCHITECTURE.md               # 系统架构、安全模型与 ADR（注意：部分早期章节仍写旧版“3 工具/仅写不读/256 KB”，实际实现以 src/ 为准）
```

### 对外接口映射（6 项业务能力 + `/health` + `/mcp`）

| 能力 | HTTP 端点 | MCP 工具名 | 读写属性 |
| --- | --- | --- | --- |
| 健康检查 | `GET` / `HEAD /health` | — | 免鉴权只读 |
| 网页预检提取 | `POST /api/extract` | `extract_url` | 只读（不写库） |
| 记闪念 | `POST /api/fleeting` | `add_fleeting` | 写入（只新建） |
| 读每日记录 | `GET /api/daily` | `get_daily` | 只读 |
| 追加每日记录 | `POST /api/daily` | `append_daily` | 写入（新建或追加） |
| 保存网页剪藏 | `POST /api/clipping` | `add_clipping` | 写入（新建或同日同 URL 幂等命中） |
| 查阅近期收件箱 | `GET /api/recent` | `list_recent_inbox` | 只读（仅限白名单目录） |

## 4. 不可破坏的安全与数据不变量

改动代码时必须守住以下底线：

1. **存储层白名单是最终防线（`src/github.ts`）**
   - `assertAllowedVaultPath` 与 `assertAllowedVaultDirPath` 仅允许以下 3 类收件箱路径：
     - 闪念：`^01-每日/zk/\d{4}-\d{2}-\d{2} \d{4}(?:-\d+)?\.md$`
     - 每日记录：`^01-每日/\d{4}/\d{2}/\d{4}-\d{2}-\d{2}\.md$`
     - 剪藏：`^Clippings/\d{4}-\d{2}-\d{2}/[^/\\]+\.md$`（且禁止 `.` 开头隐藏文件与 `..`）
   - 严禁暴露任意路径读写、删除、重命名接口；严禁访问 `30-知识库/`、`Templates/`、`_meta/` 或仓库根目录。

2. **绝不覆写闪念与剪藏，谨慎处理 GitHub 状态码**
   - 闪念与剪藏只走不带 `sha` 的 `createFile` / `createUniqueFile` / `saveClippingDeduplicated`。
   - `GitHubVaultStore.createFile` 必须严格区分 422 的 `"sha" wasn't supplied`（映射为 `409 FILE_ALREADY_EXISTS`，可递增后缀或触发同 URL 判重）与其他 422（如分支不存在，必须立即失败为 `502 GITHUB_WRITE_ERROR`，绝不能重试 20 次）。
   - `getFile` 遇到 `encoding !== "base64"` 且非 0 字节文件（GitHub 对 >1 MB 文件不内联 base64）必须抛 `422 GITHUB_FILE_TOO_LARGE`，严禁静默当空文件返回导致覆盖原文件。

3. **Obsidian 知识库格式契约（`src/formatter.ts`，详见 `docs/FILE_FORMATS.md`）**
   - `topics:` 在闪念与剪藏中**强制锁死为空标量**（确保进入 `Categories/Bases/每周队列.base`），不得接受调用方传入 `topics`。
   - YAML Frontmatter **禁止包含 `#` 注释**；空标量写成 `key:`（冒号后无空格）；空数组写成 `[]`；非空字符串标量经 `yamlQuote`/`yamlScalar` 折叠换行并用 `JSON.stringify` 转义，防止 Frontmatter 注入或提前闭合；双链写成 `  - "[[...]]"`。
   - 统一 UTF-8、LF 换行、文件尾固定**单个** `\n`；文件名清洗需保持 Unicode 合法（`toWellFormed()` + 码点截断，不截断半个 Emoji）并回避 Windows 保留名。
   - `appendToDailyNote` 只能修改 `## 工作记录` 区块与 Frontmatter 的 `modified_at`，定位二级标题时必须跳过 ```` ``` ```` 与 `~~~` 围栏代码块内部内容。

4. **SSRF 与出站安全（`src/clipper.ts`）**
   - `clipUrl` 在任何出站请求之前必须执行 `validateUrlStructure`（仅 `http:`/`https:`、禁内嵌账密、禁 `localhost`/`.local`/`.internal`、禁私有/保留 IPv4/IPv6/映射地址/NAT64）。
   - 本地回退抓取必须通过 `pinnedRequest` 在 socket `lookup` 回调中解析并校验全部 IP（防 DNS Rebinding），且使用 `redirect: "manual"` 逐跳校验（最多 5 跳），限制响应体大小（默认 5 MB）与总超时。
   - `add_clipping` 在调用方传入 `markdown` 透传模式时，**不得发起任何网页网络请求**（只做 URL 格式规范化与追踪参数剥离），以安全支持内网链接和登录墙站点。

5. **鉴权与错误脱敏（`src/server.ts`、`src/mcp.ts`）**
   - 除 `GET/HEAD /health` 外，全部请求必须经 SHA-256 + `timingSafeEqual` 校验 `Authorization: Bearer <API_TOKEN>`。
   - 只有 `AppError` 的 `code`/`message` 可返回给客户端；任何未预期异常必须记入 `console.error` 并统一脱敏为 `INTERNAL_ERROR`（HTTP `500` / MCP `[INTERNAL_ERROR] Internal server error`），严禁泄漏原始错误信息或堆栈。

## 5. 测试与变更同步清单

- **测试编写约定**：
  - 优先通过构造函数/参数依赖注入进行隔离测试：`VaultStore`（见 `test/server.test.ts` 的 `MemoryVaultStore`）、`fetchImpl`、`lookupImpl`、`clipImpl`、`now`、`loadConfig(env, false)`。
  - 所有测试必须确定性、无外网依赖、快速完成。
- **修改对外能力时的同步清单**：
  1. `src/tools.ts`：更新 Zod schema、类型定义与 `InboxService` 方法。
  2. `src/server.ts`：同步 HTTP 路由、查询/请求体解析与状态码（创建 `201`、读取/追加/幂等命中 `200`）。
  3. `src/mcp.ts`：同步 MCP 工具注册、`inputSchema`、`annotations`、描述文案与 `MCP_SERVER_INSTRUCTIONS`（注意不要向外部 Agent 暴露仓库内部目录/白名单细节）。
  4. `test/`：补充正常路径、边界与安全回归测试，运行 `npm run typecheck && npm test`。
  5. 文档：若涉及接口、环境变量、文件格式或 Agent 协作流程变更，同步更新 `.env.example`、`README.md`、`docs/FILE_FORMATS.md`、`docs/ARCHITECTURE.md`。
