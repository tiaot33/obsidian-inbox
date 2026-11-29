import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { AppError } from "./errors.js";
import type { InboxService } from "./tools.js";

export const MCP_SERVER_INSTRUCTIONS = `按用户意图选择对应流程，通过 obsidian-inbox MCP 工具完成操作。

## 1. 剪藏网页 / 资料
1. 获取正文：
   - 公开网页：先调用 extract_url 提取正文与元数据。
   - 代码仓库、社交媒体、登录墙或 extract_url 失败/内容残缺的页面：改用当前环境可用的其他读取/抓取工具获取完整内容；仍无法获取时请用户提供正文。
   - 用户已直接提供正文或内网链接：跳过 extract_url。
2. 整理内容与元数据：
   - 去噪：移除导航栏、广告、订阅弹窗、页脚等无关噪音，保留正文、代码块及完整绝对 URL 的图片和链接。
   - 一句话摘要：用 1 句客观陈述概括核心内容，写入 description 并在正文开头使用 Obsidian Callout 展示：
     > [!summary] 摘要
     > <一句话摘要>
     默认不生成长篇总结或分节导读，除非用户明确要求。
   - 外文翻译：原文非中文时，默认提供完整简体中文译文并附原文（保留原结构；代码块只译注释，不译代码）；用户要求只存原文时跳过翻译。
   - 正文排版：
     - 中文：# <标题> + [!summary] Callout + 去噪原文。
     - 外文：# <中文标题> + [!summary] Callout + ## 中文翻译 + --- + ## 原文。
   - 元数据：补齐 title、description、author、published（YYYY-MM-DD，无法确认则省略）、tags（3–8 个简洁英文标签，不含 #）。
3. 写入：调用 add_clipping 传入整理后的 markdown 与元数据，完成后向用户返回保存路径与一句话摘要。

## 2. 记闪念
- 调用 add_fleeting：保留用户核心内容，补齐简短 title、一句话 description 与 1–5 个英文 tags。

## 3. 记每日工作日志
1. 先调用 get_daily 读取当天已有记录，避免重复。
2. 将新增工作整理为结果导向的简明列表项（细节用 2 空格缩进作为子项）。
3. 调用 append_daily 追加写入。

## 4. 查阅近期记录
- 调用 list_recent_inbox 列出近期条目；需要查看详情时传入 readPath 读取单篇。`;

function formatToolError(err: unknown): {
  content: Array<{ type: "text"; text: string }>;
  isError: true;
} {
  if (err instanceof AppError) {
    return {
      isError: true,
      content: [{ type: "text", text: `[${err.code}] ${err.message}` }],
    };
  }
  console.error("[obsidian-inbox] Unhandled MCP tool error:", err);
  return {
    isError: true,
    content: [{ type: "text", text: "[INTERNAL_ERROR] Internal server error" }],
  };
}

export function createMcpServer(service: InboxService): McpServer {
  const server = new McpServer(
    {
      name: "obsidian-inbox",
      version: "1.1.0",
    },
    {
      instructions: MCP_SERVER_INSTRUCTIONS,
    },
  );

  server.registerTool(
    "extract_url",
    {
      title: "Extract Webpage Content (Preview Only)",
      description:
        "Fetch a public http(s) URL (or extract the first URL from share text), strip tracking params, and extract clean Markdown + metadata WITHOUT writing to the vault. If extraction fails or is incomplete (e.g. login wall, social media, code repo), fetch content with other tools and pass `markdown` directly to add_clipping.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        url: z
          .string()
          .trim()
          .min(1)
          .max(4096)
          .describe("Public http(s) URL, or share text containing an http(s) URL."),
      },
    },
    async ({ url }) => {
      try {
        const result = await service.extractUrl({ url });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "add_fleeting",
    {
      title: "Add Fleeting Note",
      description: "Save a quick fleeting note (闪念). Never overwrites existing files.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        content: z.string().trim().min(1).max(20000).describe("The fleeting note content in Markdown."),
        title: z
          .string()
          .trim()
          .max(200)
          .optional()
          .describe("Optional short title; defaults to the timestamp."),
        description: z
          .string()
          .trim()
          .max(500)
          .optional()
          .describe("Optional one-sentence summary."),
        tags: z
          .array(z.string().trim().min(1).max(60))
          .max(20)
          .optional()
          .describe("Optional concise English tech tags (without leading #)."),
      },
    },
    async ({ content, title, description, tags }) => {
      try {
        const result = await service.addFleeting({ content, title, description, tags });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "get_daily",
    {
      title: "Read Daily Note",
      description:
        "Read the daily note for a given date if it exists. Call this before append_daily to avoid duplicating items already logged today.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        date: z
          .string()
          .trim()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe(`Optional target date in YYYY-MM-DD format; defaults to today in ${service.timeZone}.`),
      },
    },
    async ({ date }) => {
      try {
        const result = await service.getDaily({ date });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "append_daily",
    {
      title: "Append Daily Work Log",
      description:
        "Append one or more work-log items to the daily note. Creates the daily note if it does not exist yet.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        content: z
          .string()
          .trim()
          .min(1)
          .max(10000)
          .describe("Work log entry (or multiple lines; 2-space indented lines become sub-bullets)."),
        date: z
          .string()
          .trim()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe(`Optional target date in YYYY-MM-DD format; defaults to today in ${service.timeZone}.`),
      },
    },
    async ({ content, date }) => {
      try {
        const result = await service.appendDaily({ content, date });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "add_clipping",
    {
      title: "Save Web Clipping",
      description:
        "Save a web clipping. Pass `markdown` + metadata directly when you have already cleaned/translated the article (or fetched a non-public/long-tail page); omit `markdown` to let the server fetch `url` directly. Idempotent for same-day duplicate URLs (`action: 'existing'`).",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        url: z
          .string()
          .trim()
          .min(1)
          .max(4096)
          .describe("Source http(s) URL (or share text containing an http(s) URL)."),
        title: z
          .string()
          .trim()
          .max(200)
          .optional()
          .describe("Optional article title."),
        markdown: z
          .string()
          .trim()
          .min(1)
          .max(300000)
          .optional()
          .describe(
            "Optional full Markdown body prepared by the AI (e.g. cleaned original text, or Chinese translation + original text for foreign articles). When provided, skips server-side webpage fetching.",
          ),
        author: z
          .union([z.string().trim().max(500), z.array(z.string().trim().min(1).max(100)).max(20)])
          .optional()
          .describe("Optional author name(s)."),
        published: z
          .string()
          .trim()
          .max(100)
          .optional()
          .describe("Optional publication date (YYYY-MM-DD or ISO date string)."),
        description: z
          .string()
          .trim()
          .max(1000)
          .optional()
          .describe("Optional concise one-sentence summary."),
        tags: z
          .array(z.string().trim().min(1).max(60))
          .max(20)
          .optional()
          .describe("Optional 3-8 concise English technical tags (without leading #)."),
      },
    },
    async ({ url, title, markdown, author, published, description, tags }) => {
      try {
        const result = await service.addClipping({
          url,
          title,
          markdown,
          author,
          published,
          description,
          tags,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "list_recent_inbox",
    {
      title: "List or Read Recent Inbox Notes",
      description:
        "List recent inbox notes (fleeting, clippings, daily), or pass `readPath` to read the content and parsed frontmatter of a specific inbox note.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        type: z
          .enum(["all", "fleeting", "clippings", "daily"])
          .optional()
          .describe("Inbox category to list; defaults to 'all'."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(30)
          .optional()
          .describe("Max items per category when listing (1..30, default 10)."),
        readPath: z
          .string()
          .trim()
          .min(1)
          .max(500)
          .optional()
          .describe("Optional exact inbox file path to read its full content and frontmatter."),
      },
    },
    async ({ type, limit, readPath }) => {
      try {
        const result = await service.listRecentInbox({ type, limit, readPath });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  return server;
}
