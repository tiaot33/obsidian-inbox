import assert from "node:assert/strict";
import test from "node:test";
import {
  appendToDailyNote,
  createDailyNote,
  formatClippingNote,
  formatFleetingNote,
  parseNoteFrontmatter,
  sanitizeFilename,
} from "../src/formatter.js";
import { assertAllowedVaultPath } from "../src/github.js";

const TZ = "Asia/Shanghai";
// 2026-11-29 17:45 Asia/Shanghai
const FIXED_NOW = new Date("2026-11-29T09:45:00.000Z");

test("formatFleetingNote matches vault conventions", () => {
  const res = formatFleetingNote({
    content: "把外部入口收敛成固定工具，比暴露整仓写权限安全得多。",
    now: FIXED_NOW,
    timeZone: TZ,
  });

  assert.equal(res.path, "01-每日/zk/2026-11-29 1745.md");
  assert.equal(res.title, "2026-11-29 1745");
  assert.match(res.markdown, /title: "2026-11-29 1745"/);
  assert.match(res.markdown, /categories:\n  - "\[\[闪念\]\]"/);
  assert.match(res.markdown, /created_at: 2026-11-29T17:45/);
  assert.match(res.markdown, /modified_at: 2026-11-29T17:45/);
  assert.match(res.markdown, /topics:\n/);
  assert.ok(!res.markdown.split("---")[1].includes("#"));
  assert.ok(res.markdown.endsWith("\n") && !res.markdown.endsWith("\n\n"));
});

test("createDailyNote matches vault daily note format", () => {
  const res = createDailyNote({
    content: "搭建 obsidian-inbox 服务端",
    now: FIXED_NOW,
    timeZone: TZ,
  });

  assert.equal(res.path, "01-每日/2026/11/2026-11-29.md");
  assert.equal(res.title, "2026/11/2026-11-29");
  assert.match(res.markdown, /tags:\n  - daily/);
  assert.match(res.markdown, /title: "2026\/11\/2026-11-29"/);
  assert.match(res.markdown, /## 工作记录\n- 搭建 obsidian-inbox 服务端\n\n## 笔记\n\n!\[\[日期索引\.base\]\]\n$/);
});

test("appendToDailyNote appends cleanly to existing daily note and updates modified_at", () => {
  const existing = [
    "---",
    "tags:",
    "  - daily",
    "aliases: []",
    'title: "2026/11/2026-11-29"',
    "description:",
    "created_at: 2026-11-29T09:10",
    "modified_at: 2026-11-29T09:15",
    "---",
    "",
    "",
    "## 工作记录",
    "- 上午处理 PR Review",
    "",
    "## 笔记",
    "",
    "![[日期索引.base]]",
    "",
  ].join("\n");

  const updated = appendToDailyNote(existing, {
    content: "下午写完 inbox MCP 服务端\n- 补完单元测试",
    now: FIXED_NOW,
    timeZone: TZ,
  });

  assert.match(updated, /created_at: 2026-11-29T09:10/);
  assert.match(updated, /modified_at: 2026-11-29T17:45/);
  assert.match(
    updated,
    /## 工作记录\n- 上午处理 PR Review\n- 下午写完 inbox MCP 服务端\n- 补完单元测试\n\n## 笔记\n\n!\[\[日期索引\.base\]\]\n$/,
  );
});

test("appendToDailyNote replaces empty template bullet placeholder", () => {
  const templateStyle = [
    "---",
    "tags:",
    "  - daily",
    "aliases: []",
    'title: "2026/11/2026-11-29"',
    "description:",
    "---",
    "",
    "## 工作记录",
    "- ",
    "",
    "",
    "## 笔记",
    "",
    "![[日期索引.base]]",
    "",
  ].join("\n");

  const updated = appendToDailyNote(templateStyle, {
    content: "排查线上延迟问题",
    now: FIXED_NOW,
    timeZone: TZ,
  });

  assert.match(updated, /modified_at: 2026-11-29T17:45/);
  assert.match(updated, /## 工作记录\n- 排查线上延迟问题\n\n## 笔记/);
  assert.ok(!updated.includes("- \n"));
});

test("appendToDailyNote ignores ## comments inside fenced code blocks and handles empty/fallback notes", () => {
  const withCodeBlock = [
    "---",
    "description: |",
    "  ---not-end-of-frontmatter",
    "---",
    "",
    "## 工作记录",
    "- 部署脚本备忘：",
    "```bash",
    "## restart service",
    "systemctl restart obsidian-inbox",
    "```",
    "",
    "## 笔记",
    "",
  ].join("\r\n");

  const updated = appendToDailyNote(withCodeBlock, {
    content: "验证网关健康检查\n  - 补充 413 测试",
    now: FIXED_NOW,
    timeZone: TZ,
  });

  assert.match(updated, /---not-end-of-frontmatter\nmodified_at: 2026-11-29T17:45\n---/);
  assert.match(
    updated,
    /```bash\n## restart service\nsystemctl restart obsidian-inbox\n```\n- 验证网关健康检查\n  - 补充 413 测试\n\n## 笔记/,
  );

  // Empty file should not emit a leading blank line
  const fromEmpty = appendToDailyNote("", {
    content: "第一条记录",
    now: FIXED_NOW,
    timeZone: TZ,
  });
  assert.equal(fromEmpty, "## 工作记录\n- 第一条记录\n");

  // Empty frontmatter ---\n--- gets modified_at populated
  const fromEmptyFm = appendToDailyNote("---\n---\n\n## 笔记\n", {
    content: "补记日志",
    now: FIXED_NOW,
    timeZone: TZ,
  });
  assert.match(fromEmptyFm, /^---\nmodified_at: 2026-11-29T17:45\n---\n\n## 工作记录\n- 补记日志\n\n## 笔记\n$/);
});

test("formatClippingNote sanitizes filename, escapes lone CR in YAML, and normalizes published date", () => {
  const res = formatClippingNote({
    url: "https://example.com/posts/go-escape",
    title: "Go: Escape Analysis / Deep Dive?",
    author: "Alice | Admin, Bob#1",
    published: "Oct 12, 2026 01:00:00 +0800",
    description: "line1\r---",
    markdown: "Escape analysis determines whether a variable can live on the stack.",
    now: FIXED_NOW,
    timeZone: TZ,
  });

  assert.equal(res.path, "Clippings/2026-11-29/Go Escape Analysis Deep Dive.md");
  assert.match(res.markdown, /categories:\n  - "\[\[Clippings\]\]"/);
  assert.match(res.markdown, /author:\n  - "\[\[Alice Admin\]\]"\n  - "\[\[Bob 1\]\]"/);
  assert.match(res.markdown, /published: 2026-10-12/);
  assert.match(res.markdown, /description: "line1 ---"/);
  assert.equal(res.markdown.split("\n---\n").length, 2, "Frontmatter must not close prematurely");
  assert.match(res.markdown, /\ntopics:\nparent:\n/);
  assert.match(res.markdown, /# Go: Escape Analysis \/ Deep Dive\?/);

  // Invalid calendar date in published is dropped instead of emitting broken date
  const badDate = formatClippingNote({
    url: "https://example.com/p",
    title: "Post",
    published: "9999-99-99",
    markdown: "Body",
    now: FIXED_NOW,
    timeZone: TZ,
  });
  assert.match(badDate.markdown, /\npublished:\n/);
});

test("sanitizeFilename handles traversal, emoji surrogate boundaries, control chars, and Windows reserved names", () => {
  assert.equal(sanitizeFilename("../../etc/passwd"), "etc passwd");
  assert.equal(sanitizeFilename("..."), "Untitled");
  assert.equal(sanitizeFilename("NUL"), "_NUL");
  assert.equal(sanitizeFilename("com1"), "_com1");

  const emojiAt100 = `${"A".repeat(99)}🚀`;
  const truncated = sanitizeFilename(emojiAt100);
  assert.ok(truncated.isWellFormed());
  assert.doesNotThrow(() => encodeURIComponent(truncated));

  const ctrlCleaned = sanitizeFilename("Hello\x07\x1b\x7fWorld");
  assert.doesNotThrow(() => assertAllowedVaultPath(`Clippings/2026-11-29/${ctrlCleaned}.md`));
});

test("formatFleetingNote and formatClippingNote support tags, description, author arrays, and parseNoteFrontmatter", () => {
  const fleeting = formatFleetingNote({
    content: "把灵活判断留给 AI Agent，服务端只守确定性护栏。",
    title: "MCP 与服务端职责切分",
    description: "服务端守白名单与格式，长尾交给 AI",
    tags: ["#Architecture", "MCP", "architecture", "AI Agent", "C#"],
    now: FIXED_NOW,
    timeZone: TZ,
  });

  assert.match(fleeting.markdown, /description: "服务端守白名单与格式，长尾交给 AI"/);
  assert.match(fleeting.markdown, /tags:\n  - "Architecture"\n  - "MCP"\n  - "AI-Agent"\n  - "C#"\n/);
  assert.match(fleeting.markdown, /\nparent:\ntopics:\n/);

  const fm = parseNoteFrontmatter(fleeting.markdown);
  assert.deepEqual(fm?.tags, ["Architecture", "MCP", "AI-Agent", "C#"]);
  assert.equal(fm?.topics, null);

  const clipping = formatClippingNote({
    url: "https://x.com/example/status/1",
    title: "Go 逃逸分析栈分配机制",
    author: ["Alice", "Bob, Alice"],
    published: "2026-11-28",
    description: "逃逸分析静态决定栈或堆分配。",
    tags: ["Go", "EscapeAnalysis"],
    markdown: "# Go 逃逸分析栈分配机制\n\n> 核心摘要\n\n---\n\n# 原文\n\nBody",
    now: FIXED_NOW,
    timeZone: TZ,
  });

  assert.match(clipping.markdown, /author:\n  - "\[\[Alice\]\]"\n  - "\[\[Bob\]\]"\n/);
  assert.match(clipping.markdown, /tags:\n  - "Go"\n  - "EscapeAnalysis"\n---/);
  assert.match(clipping.markdown, /\ntopics:\nparent:\n/);
  const clipFm = parseNoteFrontmatter(clipping.markdown);
  assert.equal(clipFm?.url, "https://x.com/example/status/1");
});
