# obsidian-inbox

面向 **AI Agent（Streamable HTTP MCP）** 与轻量外部入口（如 iOS 快捷指令）的受控 Obsidian 知识库写入服务。

- **设计理念**：服务端锁死路径白名单、文件名清洗、YAML Frontmatter 格式护栏与基础网页提取，并通过 MCP `instructions` 下发统一操作流程；长尾站点获取、内容去噪、一句话摘要与外文翻译交给 AI Agent 完成。
- **文档导航**：
  - 写入文件格式与完整样例：[docs/FILE_FORMATS.md](./docs/FILE_FORMATS.md)
  - 架构设计、安全边界与决策记录：[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)

## 暴露的受控接口与 MCP 工具

| 功能 | HTTP 端点 | MCP 工具名 | 类型 | 锁定路径与护栏 |
| --- | --- | --- | --- | --- |
| 网页预检提取 | `POST /api/extract` | `extract_url` | 只读 | 校验公网 URL（防 SSRF）、自动提取分享文案中的链接并剥离追踪参数，通过 Defuddle 提取 Markdown 与元数据（不写库） |
| 记闪念 | `POST /api/fleeting` | `add_fleeting` | 写入 | 锁定 `01-每日/zk/YYYY-MM-DD HHmm.md`；只新建不覆盖（同分钟自动补 `-2`）；`topics:` 锁死为空 |
| 读每日记录 | `GET /api/daily` | `get_daily` | 只读 | 仅读取 `01-每日/YYYY/MM/YYYY-MM-DD.md`，供 AI 追加前去重与对齐格式 |
| 追加每日记录 | `POST /api/daily` | `append_daily` | 写入 | 不存在则套模板新建；已存在则只追加到 `## 工作记录` 下，`409` 自动重试 |
| 保存网页剪藏 | `POST /api/clipping` | `add_clipping` | 写入 | 锁定 `Clippings/YYYY-MM-DD/<标题>.md`；支持**直传 AI 整理好的 `markdown`**（覆盖登录墙/长尾来源）或仅传 `url` 由服务端抓取；写入前通过 GitHub Code Search 在 `Clippings/` 与 `00-临时/` 跨天 URL 幂等判重（同日碰撞兜底）；`topics:` 锁死为空进每周队列 |
| 查阅近期收件箱 | `GET /api/recent` | `list_recent_inbox` | 只读 | 仅限列举或按 `readPath` 读取 `01-每日` 与 `Clippings` 白名单内文件，绝不访问 `30-知识库/` |

- 不提供删除、重命名、任意路径读写接口。
- 除 `GET /health` 外，全部端点统一校验 `Authorization: Bearer <API_TOKEN>`。

## 1. 准备 GitHub Fine-grained PAT

在 GitHub → **Settings → Developer settings → Personal access tokens → Fine-grained tokens** 创建一把最小权限 Token：

- **Repository access**：仅选择目标知识库（如 `tiaot33/programming`）
- **Repository permissions**：只开 **Contents: Read and write**，其余全部留 `No access`

## 2. 配置与部署（VPS）

```bash
cp .env.example .env
# 生成一个随机 API_TOKEN
openssl rand -hex 32
# 编辑 .env，填入 API_TOKEN 与 GITHUB_TOKEN
```

### Docker Compose 启动（推荐）

`docker-compose.yml` 默认只监听 `127.0.0.1:3000`，由 VPS 上的 Caddy / Nginx 提供 HTTPS 反代：

```bash
docker compose up -d --build
```

Caddy 反代示例：

```caddyfile
inbox.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

### 本地直接运行 / 测试

```bash
npm install
npm test
npm run dev
```

## 3. AI Agent 接入（Streamable HTTP MCP，推荐）

在支持 Remote MCP 的客户端（Claude Code、Codex、Antigravity、Cursor 等）中添加配置即可（无需额外安装本地 Skill，服务端在 MCP `initialize` 响应的 `instructions` 中自带操作流程）：

```json
{
  "mcpServers": {
    "obsidian-inbox": {
      "url": "https://inbox.example.com/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_API_TOKEN>"
      }
    }
  }
}
```

接入后，AI Agent 会按 MCP `instructions` 自动执行：
- **剪藏**：常规网页先 `extract_url` 预检，GitHub / X / 公众号 / 内网等长尾来源自动调用自身工具获取内容，默认去噪并生成**一句话摘要（Obsidian `[!summary]` Callout）+（外文附完整中文翻译）+ 原文**后通过 `add_clipping` 入库（不做长篇总结）。
- **每日记录**：先调 `get_daily` 检查今日已有记录再去重调用 `append_daily`。
- **闪念**：自动补齐简短标题、`description` 与英文技术 `tags`。

## 4. HTTP API / iOS 快捷指令调用示例

### 记闪念

```bash
curl -X POST https://inbox.example.com/api/fleeting \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"content": "把外部入口收敛成固定工具，不容易搞乱仓库。", "tags": ["Architecture"]}'
```

可选字段：`title`、`description`、`tags`。

### 读取 / 追加每日记录

```bash
# 读取当天记录
curl -H "Authorization: Bearer $API_TOKEN" "https://inbox.example.com/api/daily"

# 追加记录
curl -X POST https://inbox.example.com/api/daily \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"content": "完成 obsidian-inbox MCP 升级"}'
```

可选字段：`date`（`YYYY-MM-DD`，不填默认东八区当天）。支持多行与 2 空格子列表缩进。

### 剪藏网页（支持直接传 URL、带分享文案的链接，或透传 `markdown`）

```bash
# 仅传 URL（或手机 App 带标题文案的分享文本），由服务端提取
curl -X POST https://inbox.example.com/api/clipping \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"url": "【好文分享】https://example.com/some-article?utm_source=ios"}'
```

可选字段：`title`、`markdown`（传入则跳过服务端抓取，适合 Safari 快捷指令直接传渲染后正文或 AI 整理后入库）、`author`、`published`、`description`、`tags`。

## 5. 配套建议（Obsidian 端）

如果本地 Obsidian 长期保持打开，建议在 `obsidian-git` 设置中把 `autoPullInterval` 设为 `10`（分钟），降低与外部写入同一天每日记录时出现合并冲突的概率。
