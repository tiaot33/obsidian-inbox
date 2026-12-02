# 写入文件格式参考

本文档描述 `obsidian-inbox` 向目标 Obsidian 知识库（GitHub 仓库）写入的 **3 种 Markdown 文件**的路径规则、YAML Frontmatter 字段定义、正文排版约定与完整样例。源码实现见 `src/formatter.ts` 与 `src/github.ts`。

---

## 总览速查

| 文件类型 | HTTP 端点 / MCP 工具 | 仓库写入路径 | 写入方式 | 重名 / 并发规则 | Git Commit 信息 |
| --- | --- | --- | --- | --- | --- |
| **1. 闪念** | `POST /api/fleeting`<br>`add_fleeting` | `01-每日/zk/YYYY-MM-DD HHmm.md` | 只新建 | 同分钟重名自动补 `-2`..`-20` | `inbox(fleeting): <title>` |
| **2. 每日记录** | `POST /api/daily`<br>`append_daily` | `01-每日/YYYY/MM/YYYY-MM-DD.md` | 不存在则新建；<br>已存在则追加 | `sha` 乐观锁，遇 `409`/`422` 自动重读合并（最多 3 次） | 新建：`inbox(daily): create YYYY-MM-DD`<br>追加：`inbox(daily): append YYYY-MM-DD` |
| **3. 网页剪藏** | `POST /api/clipping`<br>`add_clipping` | `Clippings/YYYY-MM-DD/<清洗后标题>.md` | 只新建（支持直传 `markdown` 或服务端抓取） | 写入前在 `Clippings/` 与 `00-临时/` 跨天 URL 幂等判重（并保留同日碰撞兜底）；不同 URL 重名补 `-2`..`-20` | `inbox(clipping): <title>` |

---

## 公共格式约定

3 种文件共享以下底层格式规则：

- **编码与换行**：统一为 UTF-8 与 LF（`\n`）。输入中的 `\r\n`、`\r`、`\u2028`、`\u2029` 均转为 `\n`；生成的文件末尾固定只保留**单个** `\n`。
- **时区与时间格式**：按环境变量 `TIMEZONE`（默认 `Asia/Shanghai`，24 小时制）计算：
  - 日期：`YYYY-MM-DD`（如 `2026-11-29`）
  - 时间戳：`YYYY-MM-DDTHH:mm`（如 `2026-11-29T18:30`，无秒、无时区后缀、不加引号）
- **YAML Frontmatter 规范**：
  - 顶层以 `---` 包裹，**不含任何 `#` 注释**。
  - 空标量统一写作 `key:`（冒号后无空格、不写 `null` 或 `""`）。
  - 空数组统一写作 `[]`。
  - 非空字符串标量（`title`、`url`、`description`）统一将内部换行折叠为单个空格、去除首尾空白后，用 `JSON.stringify` 生成双引号字符串，防止换行或特殊字符破坏 Frontmatter 边界。
  - Obsidian 内部双链统一写作双引号包裹的数组项，例如 `- "[[闪念]]"`。

---

## 1. 闪念文件（Fleeting Note）

用于随时记录碎片想法，落入知识库的闪念目录，自动汇聚到 Obsidian 的 `Categories/闪念` 视图中。

### 路径与写入规则

- **路径模板**：`01-每日/zk/YYYY-MM-DD HHmm.md`
- **存储层白名单正则**：`^01-每日/zk/\d{4}-\d{2}-\d{2} \d{4}(?:-\d+)?\.md$`
- **文件名与 `title` 的关系**：文件名始终由写入时刻的时间戳决定；即使请求传入了自定义 `title`，**文件名也不会改变**，`title` 仅写入 YAML Frontmatter 和 Git Commit 信息。
- **同分钟多条防覆盖**：同一分钟内写入第 2 条及以上闪念时，路径自动递增后缀为 `2026-11-29 1830-2.md`、`2026-11-29 1830-3.md`（最多至 `-20`，超出返回 `409 FILE_ALREADY_EXISTS`）。

### Frontmatter 字段（按实际输出顺序）

| 字段 | 格式 | 取值说明 |
| --- | --- | --- |
| `tags` | `[]` 或多行数组 | 未传或为空时输出 `tags: []`；传入 `tags` 时去 `#`、去重并转为双引号多行列表 |
| `aliases` | `[]` | 固定空数组 |
| `title` | `"..."` | 传入 `title` 非空时取传入值；未传或全空白时默认取 `YYYY-MM-DD HHmm`（即使文件名因重名变为 `-2.md`，此处仍不带 `-2`） |
| `description` | `"..."` 或空标量 | 传入 `description` 非空时输出双引号字符串；未传时留空 `description:` |
| `categories` | 数组 | 固定单项 `["[[闪念]]"]`（多行列表写法） |
| `parent` | 空标量 | 固定留空 `parent:` |
| `topics` | 空标量 | **服务端固定锁死为空** `topics:` |
| `created_at` | `YYYY-MM-DDTHH:mm` | 写入时刻 |
| `modified_at` | `YYYY-MM-DDTHH:mm` | 与 `created_at` 相同 |

### 正文规则

`---` 闭合后空 1 行，原样写入去除首尾空白后的 `content`（支持多段 Markdown，不自动加标题或列表前缀）。

### 示例

#### 示例 1A：仅传 `content`（默认标题）

请求入参（假设写入时间为 `2026-11-29 18:30`）：

```json
{
  "content": "把外部入口收敛成固定工具，比暴露整仓写权限安全得多。\n\n后续只需要在 Categories/闪念 里定期清理。"
}
```

生成文件路径：`01-每日/zk/2026-11-29 1830.md`

生成文件内容：

```markdown
---
tags: []
aliases: []
title: "2026-11-29 1830"
description:
categories:
  - "[[闪念]]"
parent:
topics:
created_at: 2026-11-29T18:30
modified_at: 2026-11-29T18:30
---

把外部入口收敛成固定工具，比暴露整仓写权限安全得多。

后续只需要在 Categories/闪念 里定期清理。
```

#### 示例 1B：传入自定义 `title`，且在同一分钟内第 2 次写入

请求入参（同样在 `2026-11-29 18:30`）：

```json
{
  "title": "SQLite WAL 并发读笔记",
  "content": "WAL 模式下读事务不会阻塞写事务，适合单机轻并发服务。"
}
```

生成文件路径：`01-每日/zk/2026-11-29 1830-2.md`

生成文件内容：

```markdown
---
tags: []
aliases: []
title: "SQLite WAL 并发读笔记"
description:
categories:
  - "[[闪念]]"
parent:
topics:
created_at: 2026-11-29T18:30
modified_at: 2026-11-29T18:30
---

WAL 模式下读事务不会阻塞写事务，适合单机轻并发服务。
```

---

## 2. 每日记录文件（Daily Note）

与 Obsidian 本地每日笔记插件共用同一路径与模板。目标日期文件不存在时按标准模板新建；已存在时只向 `## 工作记录` 区块追加条目，不改动其他段落。

### 路径与写入规则

- **路径模板**：`01-每日/YYYY/MM/YYYY-MM-DD.md`
- **存储层白名单正则**：`^01-每日/\d{4}/\d{2}/\d{4}-\d{2}-\d{2}\.md$`
- **日期决定方式**：传入可选参数 `date`（`YYYY-MM-DD` 合法公历日期）时写入指定日期；未传时取 `TIMEZONE` 下的当天日期。

### 输入 `content` 的列表格式化规则

无论新建还是追加，传入的 `content` 都会按行转换为 Markdown 无序列表：

1. 自动忽略纯空行，以及仅有列表符号无正文的空占位行（如 `-`、`*`、`- `）。
2. 每行去除前导空白后，若已以 `- ` 开头则保留，否则自动补上 `- ` 前缀。
3. 支持多级子列表缩进（第 2 条起生效，第 1 条始终顶格）：行首 `\t` 按 2 个空格折算，缩进达到 2、4、6、8 个空格时对应保留 1～4 级（每级 2 空格）缩进。

### 形态 A：当天文件不存在时（新建）

#### Frontmatter 字段（按实际输出顺序）

| 字段 | 格式 | 取值说明 |
| --- | --- | --- |
| `tags` | 数组 | 固定多行列表 `tags:\n  - daily` |
| `aliases` | `[]` | 固定空数组 |
| `title` | `"YYYY/MM/YYYY-MM-DD"` | 对应目标日期路径前缀（不含 `.md`） |
| `description` | 空标量 | 固定留空 `description:` |
| `created_at` | `YYYY-MM-DDTHH:mm` | 实际写入时刻（即使通过 `date` 补记历史日期，此处仍记录当前写入时间） |
| `modified_at` | `YYYY-MM-DDTHH:mm` | 与 `created_at` 相同 |

#### 新建正文结构

`---` 闭合后留 **2 个空行**，依次输出 `## 工作记录`（紧跟列表项，标题与首条记录之间不空行）与 `## 笔记`（含嵌入视图 `![[日期索引.base]]`）。

### 形态 B：当天文件已存在时（追加）

- **Frontmatter 更新**：保持原有字段与 `created_at` 不变，仅将 `modified_at` 更新为当前写入时刻（若原 Frontmatter 缺少 `modified_at` 则在末尾补上；若原文件无 Frontmatter 则不补建）。
- **正文追加定位**（自动跳过 ```` ``` ```` 与 `~~~` 围栏代码块内部的 `## ...` 注释行）：
  - **存在 `## 工作记录`**：若该节下仅有空白或单个空模板占位符 `- `，则直接**替换**该占位符；否则追加到该节最后一条非空内容之后、下一个二级标题 `## ` 之前。
  - **不存在 `## 工作记录`**：若存在 `## 笔记`，插入到 `## 笔记` 上方；否则追加到文件末尾。

### 示例

#### 示例 2A：当天首次写入（新建文件）

请求入参（`2026-11-29 18:30`）：

```json
{
  "content": "搭建 obsidian-inbox 服务端\n验证 Caddy HTTPS 反代配置"
}
```

生成文件路径：`01-每日/2026/11/2026-11-29.md`

生成文件内容：

```markdown
---
tags:
  - daily
aliases: []
title: "2026/11/2026-11-29"
description:
created_at: 2026-11-29T18:30
modified_at: 2026-11-29T18:30
---


## 工作记录
- 搭建 obsidian-inbox 服务端
- 验证 Caddy HTTPS 反代配置

## 笔记

![[日期索引.base]]
```

#### 示例 2B：同日稍后再次调用（向已有文件追加多行与缩进子项）

请求入参（`2026-11-29 21:15`）：

```json
{
  "content": "补充 iOS 快捷指令联调\n  - 闪念快捷指令测试通过\n  - 网页剪藏共享表单测试通过"
}
```

更新后的 `01-每日/2026/11/2026-11-29.md` 内容（`modified_at` 已更新，`## 笔记` 原封不动）：

```markdown
---
tags:
  - daily
aliases: []
title: "2026/11/2026-11-29"
description:
created_at: 2026-11-29T18:30
modified_at: 2026-11-29T21:15
---


## 工作记录
- 搭建 obsidian-inbox 服务端
- 验证 Caddy HTTPS 反代配置
- 补充 iOS 快捷指令联调
  - 闪念快捷指令测试通过
  - 网页剪藏共享表单测试通过

## 笔记

![[日期索引.base]]
```

---

## 3. 网页剪藏文件（Clipping Note）

支持两种内容来源模式：
1. **AI Agent 整理透传模式（推荐）**：AI 通过 `extract_url` 或其他工具获取内容、去噪并补齐一句话摘要（外文附完整中文翻译）与完整原文后，将 `markdown` 与元数据直接传给 `add_clipping`；服务端仅做 URL 清洗与格式护栏落盘，不重复发起网络请求。
2. **服务端直抓模式（快捷指令等极简入口）**：仅传入 `url`（或包含链接的手机分享文案），由服务端自动剥离 `utm_*`/`spm`/`fbclid` 等追踪参数并通过 Defuddle 提取正文与元数据后写入 `Clippings/` 目录。

### 路径与文件名清洗规则

- **路径模板**：`Clippings/YYYY-MM-DD/<清洗后标题>.md`（其中 `YYYY-MM-DD` 为**剪藏当天日期**，非文章发布日期）
- **存储层白名单正则**：`^Clippings/\d{4}-\d{2}-\d{2}/[^/\\]+\.md$`（同时禁止 `.` 开头的隐藏文件与 `..`）
- **标题来源优先级**：请求传入的 `title` > 传入 `markdown` 顶部的 `# 一级标题`（透传模式）或网页提取的 `title`（直抓模式）> URL 域名 > `"Untitled"`。
- **文件名清洗步骤（`sanitizeFilename`）**：
  1. 将控制字符、零宽字符与双向控制符替换为空格；
  2. 将文件系统与双链禁用字符 `/ \ : * ? " < > | # ^ [ ]` 替换为空格；
  3. 将连续两个及以上点号 `..` 替换为空格，合并连续空白为单个空格，去掉首尾 `.` 和空格；
  4. 按 Unicode 码点最多保留前 **100** 个字符（不截断半个 Emoji）；
  5. 若命中 Windows 保留名（`CON`、`PRN`、`AUX`、`NUL`、`COM1`–`COM9`、`LPT1`–`LPT9`，忽略大小写），自动加前缀 `_`（如 `_NUL.md`）；
  6. 若清洗后为空字符串，回退为 `clipping-HHmm.md`（如 `clipping-1830.md`）。
- **跨天与同日 URL 幂等判重及重名防覆盖**：
  - 写入前会先通过 GitHub Code Search 在 `Clippings/` 与 `00-临时/` 检索候选 Markdown，并用 `yaml` 解析候选文件的 Frontmatter `url`（或 `source`）字段做归一化比对；命中则直接幂等返回已有文件路径（`action: "existing"`，HTTP `200`），不新建副本；
  - 若搜索未命中但当天同名文件已存在，仍会触发同日碰撞二次核验：归一化 URL 相同则返回 `action: "existing"`，只有不同 URL 恰好同名时才自动追加 `-2`..`-20`（如 `Go Escape Analysis Deep Dive-2.md`）。

### Frontmatter 字段（按实际输出顺序）

| 字段 | 格式 | 取值说明 |
| --- | --- | --- |
| `title` | `"..."` | 文章标题（保留原始标点符号，如 `:`、`/`、`?`，仅折叠换行并做双引号转义） |
| `url` | `"..."` | 剥离追踪参数后的规范化 URL |
| `author` | 双链数组或空标量 | 支持传入字符串或字符串数组；按 `,`、`，`、`;`、`；` 拆分并剥离 `[ ] " \| # ^ \ /` 后写成多行 `- "[[作者名]]"`；无作者时留空写作 `author:` |
| `published` | `YYYY-MM-DD` 或空标量 | 能解析为合法公历日期时输出 `YYYY-MM-DD`（不加引号）；缺失或日期非法时留空写作 `published:` |
| `description` | `"..."` 或空标量 | 摘要存在时输出双引号字符串；缺失时留空写作 `description:` |
| `categories` | 数组 | 固定单项 `["[[Clippings]]"]`（多行列表写法） |
| `topics` | 空标量 | **服务端固定锁死为空** `topics:`，使新剪藏一律进入 `Categories/Bases/每周队列.base` 待归档队列 |
| `parent` | 空标量 | 固定留空 `parent:` |
| `created_at` | `YYYY-MM-DDTHH:mm` | 剪藏写入时刻 |
| `modified_at` | `YYYY-MM-DDTHH:mm` | 与 `created_at` 相同 |
| `tags` | `[]` 或多行数组 | 未传或为空时输出 `tags: []`；传入 `tags` 时去 `#`、去重并转为双引号多行列表 |

### 正文规则

- `---` 闭合后空 1 行。
- 若 Defuddle 提取出的 Markdown **未以一级标题 `# ` 开头**，服务端自动在正文顶部补上 `# <title>` 并空 1 行后再接正文。
- 若提取出的 Markdown **已以 `# ` 开头**，直接输出提取正文，不重复添加一级标题。

### 示例

#### 示例 3A：网页元数据完整，且提取正文未自带一级标题

请求入参（`2026-11-29 18:30`）：

```json
{
  "url": "https://go.dev/blog/escape-analysis"
}
```

假设网页提取出标题 `Go: Escape Analysis / Deep Dive?`、作者 `Alice Chen, Bob Lee`、发布时间 `2026-10-12T08:00:00Z` 及摘要：

生成文件路径：`Clippings/2026-11-29/Go Escape Analysis Deep Dive.md`（标题中的 `:`、`/`、`?` 在文件名中已被清洗，Frontmatter 与 H1 中保留原样）

生成文件内容：

```markdown
---
title: "Go: Escape Analysis / Deep Dive?"
url: "https://go.dev/blog/escape-analysis"
author:
  - "[[Alice Chen]]"
  - "[[Bob Lee]]"
published: 2026-10-12
description: "深入理解 Go 编译器的逃逸分析规则与栈分配优化。"
categories:
  - "[[Clippings]]"
topics:
parent:
created_at: 2026-11-29T18:30
modified_at: 2026-11-29T18:30
tags: []
---

# Go: Escape Analysis / Deep Dive?

逃逸分析决定了变量分配在栈上还是堆上。

## 常见逃逸场景

返回局部变量指针时，编译器会将其分配到堆上。
```

#### 示例 3B：网页缺少作者/日期/摘要，且提取正文已自带 `# ` 标题

请求入参（`2026-11-29 18:30`）：

```json
{
  "url": "https://example.com/notes/minimal-mcp"
}
```

生成文件路径：`Clippings/2026-11-29/Minimal Streamable HTTP MCP.md`

生成文件内容：

```markdown
---
title: "Minimal Streamable HTTP MCP"
url: "https://example.com/notes/minimal-mcp"
author:
published:
description:
categories:
  - "[[Clippings]]"
topics:
parent:
created_at: 2026-11-29T18:30
modified_at: 2026-11-29T18:30
tags: []
---

# Minimal Streamable HTTP MCP

无状态模式下每次请求可独立创建 Transport 并在响应结束时销毁。
```

#### 示例 3C：AI Agent 按 MCP `instructions` 去噪、补齐一句话摘要与外文翻译后透传 `markdown`

请求入参（`2026-11-29 18:30`，URL 含追踪参数会被自动剥离）：

```json
{
  "url": "https://x.com/example_dev/status/1888888888?s=20&utm_source=share",
  "title": "Go 逃逸分析栈分配机制",
  "author": ["Example Dev"],
  "published": "2026-11-28",
  "description": "Go 编译器在编译期静态判断对象生命周期是否超出当前栈帧，从而决定栈或堆分配。",
  "tags": ["Go", "Compiler", "EscapeAnalysis"],
  "markdown": "# Go 逃逸分析栈分配机制\n\n> [!summary] 摘要\n> Go 编译器在编译期静态判断对象生命周期是否超出当前栈帧，从而决定栈或堆分配。\n\n## 中文翻译\n\n如果编译器无法证明变量在函数返回后不再被引用，该变量就会逃逸到堆上。\n\n---\n\n## 原文\n\nIf the compiler cannot prove a variable is unused after the function returns, it escapes to the heap."
}
```

生成文件路径：`Clippings/2026-11-29/Go 逃逸分析栈分配机制.md`

生成文件内容：

```markdown
---
title: "Go 逃逸分析栈分配机制"
url: "https://x.com/example_dev/status/1888888888"
author:
  - "[[Example Dev]]"
published: 2026-11-28
description: "Go 编译器在编译期静态判断对象生命周期是否超出当前栈帧，从而决定栈或堆分配。"
categories:
  - "[[Clippings]]"
topics:
parent:
created_at: 2026-11-29T18:30
modified_at: 2026-11-29T18:30
tags:
  - "Go"
  - "Compiler"
  - "EscapeAnalysis"
---

# Go 逃逸分析栈分配机制

> [!summary] 摘要
> Go 编译器在编译期静态判断对象生命周期是否超出当前栈帧，从而决定栈或堆分配。

## 中文翻译

如果编译器无法证明变量在函数返回后不再被引用，该变量就会逃逸到堆上。

---

## 原文

If the compiler cannot prove a variable is unused after the function returns, it escapes to the heap.
```
