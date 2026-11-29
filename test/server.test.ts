import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { AppError } from "../src/errors.js";
import {
  assertAllowedVaultDirPath,
  assertAllowedVaultPath,
  type VaultDirEntry,
  type VaultFile,
  type VaultStore,
  type WriteResult,
} from "../src/github.js";
import { createHttpServer } from "../src/server.js";
import { InboxService } from "../src/tools.js";

class MemoryVaultStore implements VaultStore {
  readonly files = new Map<string, { content: string; sha: string }>();
  private rev = 0;
  conflictNextUpdateOnce = false;
  throwUnhandledOnCreate = false;

  async getFile(filePath: string): Promise<VaultFile | null> {
    assertAllowedVaultPath(filePath);
    const entry = this.files.get(filePath);
    if (!entry) return null;
    return { path: filePath, content: entry.content, sha: entry.sha };
  }

  async listDir(dirPath: string): Promise<VaultDirEntry[]> {
    assertAllowedVaultDirPath(dirPath);
    const prefix = `${dirPath}/`;
    const childDirs = new Set<string>();
    const entries: VaultDirEntry[] = [];

    for (const [fullPath, file] of this.files.entries()) {
      if (!fullPath.startsWith(prefix)) continue;
      const rest = fullPath.slice(prefix.length);
      const slashIdx = rest.indexOf("/");
      if (slashIdx === -1) {
        entries.push({
          name: rest,
          path: fullPath,
          type: "file",
          sha: file.sha,
          size: Buffer.byteLength(file.content, "utf8"),
        });
      } else {
        const dirName = rest.slice(0, slashIdx);
        if (!childDirs.has(dirName)) {
          childDirs.add(dirName);
          entries.push({
            name: dirName,
            path: `${dirPath}/${dirName}`,
            type: "dir",
            sha: `dir-${dirName}`,
          });
        }
      }
    }

    return entries;
  }

  async createFile(filePath: string, content: string, _message: string): Promise<WriteResult> {
    assertAllowedVaultPath(filePath);
    if (this.throwUnhandledOnCreate) {
      this.throwUnhandledOnCreate = false;
      throw new Error("secret-internal-stack-detail");
    }
    if (this.files.has(filePath)) {
      throw new AppError(409, "FILE_ALREADY_EXISTS", `Exists: ${filePath}`);
    }
    const sha = `sha-${++this.rev}`;
    this.files.set(filePath, { content, sha });
    return { path: filePath, sha, commitSha: `commit-${this.rev}` };
  }

  async updateFile(filePath: string, content: string, sha: string, _message: string): Promise<WriteResult> {
    assertAllowedVaultPath(filePath);
    if (this.conflictNextUpdateOnce) {
      this.conflictNextUpdateOnce = false;
      throw new AppError(409, "CONFLICT", "Simulated concurrent write");
    }
    const existing = this.files.get(filePath);
    if (!existing || existing.sha !== sha) {
      throw new AppError(409, "CONFLICT", "Stale sha");
    }
    const nextSha = `sha-${++this.rev}`;
    this.files.set(filePath, { content, sha: nextSha });
    return { path: filePath, sha: nextSha, commitSha: `commit-${this.rev}` };
  }

  async createUniqueFile(basePath: string, content: string, message: string, maxAttempts = 20): Promise<WriteResult> {
    for (let i = 1; i <= maxAttempts; i++) {
      const candidate = i === 1 ? basePath : `${basePath.slice(0, -3)}-${i}.md`;
      try {
        return await this.createFile(candidate, content, message);
      } catch (err) {
        if (err instanceof AppError && err.code === "FILE_ALREADY_EXISTS" && i < maxAttempts) {
          continue;
        }
        throw err;
      }
    }
    throw new AppError(409, "FILE_ALREADY_EXISTS", "Exhausted attempts");
  }
}

async function startTestServer(timeZone = "Asia/Shanghai") {
  const store = new MemoryVaultStore();
  let clipFetchCount = 0;
  const fixedNow = new Date("2026-11-29T09:45:00.000Z"); // 2026-11-29 17:45 Asia/Shanghai
  const service = new InboxService({
    store,
    timeZone,
    now: () => fixedNow,
    clipperOptions: { timeoutMs: 5000, minContentLength: 20 },
    clipImpl: async (url) => {
      clipFetchCount++;
      return {
        url,
        title: "Sample Clipped Article",
        author: "Author One",
        published: "2026-11-28",
        description: "Summary here",
        markdown: "This is the cleaned Markdown body extracted from the webpage.",
        wordCount: 10,
      };
    },
  });

  const server = createHttpServer({ apiToken: "secret-token", service });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    store,
    getClipFetchCount: () => clipFetchCount,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test("loadConfig validates timezone, port bounds, strict integer format, and WEB_DEFUDDLE_BASE_URL", () => {
  const baseEnv: NodeJS.ProcessEnv = {
    API_TOKEN: "tok",
    GITHUB_TOKEN: "pat",
    GITHUB_OWNER: "tiaot33",
    GITHUB_REPO: "programming",
  };

  const cfg = loadConfig({ ...baseEnv, TIMEZONE: "America/New_York", PORT: "8080" }, false);
  assert.equal(cfg.timezone, "America/New_York");
  assert.equal(cfg.port, 8080);
  assert.equal(cfg.webDefuddleBaseUrl, "https://defuddle.md");

  const disabledDefuddle = loadConfig({ ...baseEnv, WEB_DEFUDDLE_BASE_URL: "off" }, false);
  assert.equal(disabledDefuddle.webDefuddleBaseUrl, "");

  assert.throws(() => loadConfig({ ...baseEnv, TIMEZONE: "UTC+8" }, false), /Invalid IANA timezone/);
  assert.throws(() => loadConfig({ ...baseEnv, PORT: "3000abc" }, false), /Invalid positive integer/);
  assert.throws(() => loadConfig({ ...baseEnv, PORT: "70000" }, false), /Invalid positive integer/);
  assert.throws(() => loadConfig({ ...baseEnv, WEB_DEFUDDLE_BASE_URL: "ftp://bad" }, false), /WEB_DEFUDDLE_BASE_URL/);
});

test("HTTP API handles share-text URL cleanup, same-URL dedup, AI markdown passthrough, and scoped inbox reads", async () => {
  const { baseUrl, store, getClipFetchCount, close } = await startTestServer();
  try {
    // GET & HEAD health check require no auth
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });

    const headHealth = await fetch(`${baseUrl}/health`, { method: "HEAD" });
    assert.equal(headHealth.status, 200);
    assert.equal(await headHealth.text(), "");

    // Missing token -> 401
    const unauth = await fetch(`${baseUrl}/api/fleeting`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "test" }),
    });
    assert.equal(unauth.status, 401);

    const authHeaders = {
      Authorization: "bearer secret-token",
      "Content-Type": "application/json",
    };

    // Payload > 512 KB -> 413
    const tooLarge = await fetch(`${baseUrl}/api/fleeting`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ content: "x".repeat(600 * 1024) }),
    });
    assert.equal(tooLarge.status, 413);

    // Fleeting note twice in same minute -> second gets -2 suffix
    const f1 = await fetch(`${baseUrl}/api/fleeting`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ content: "第一条闪念", description: "闪念摘要", tags: ["Ideas"] }),
    });
    assert.equal(f1.status, 201);
    const f1Json = (await f1.json()) as { path: string };
    assert.equal(f1Json.path, "01-每日/zk/2026-11-29 1745.md");

    const f2 = await fetch(`${baseUrl}/api/fleeting`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ content: "第二条闪念" }),
    });
    assert.equal(f2.status, 201);
    const f2Json = (await f2.json()) as { path: string };
    assert.equal(f2Json.path, "01-每日/zk/2026-11-29 1745-2.md");

    // GET /api/daily before creation -> exists: false
    const d0 = await fetch(`${baseUrl}/api/daily`, { headers: authHeaders });
    assert.equal(d0.status, 200);
    const d0Json = (await d0.json()) as { exists: boolean; content: string | null };
    assert.equal(d0Json.exists, false);
    assert.equal(d0Json.content, null);

    // Daily note create + append (with simulated 409 conflict retry) + GET /api/daily
    const d1 = await fetch(`${baseUrl}/api/daily`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ content: "完成接口设计" }),
    });
    assert.equal(d1.status, 201);

    store.conflictNextUpdateOnce = true;
    const d2 = await fetch(`${baseUrl}/api/daily`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ content: "完成 Docker 配置" }),
    });
    assert.equal(d2.status, 200);

    const dRead = await fetch(`${baseUrl}/api/daily`, { headers: authHeaders });
    const dReadJson = (await dRead.json()) as { exists: boolean; content: string };
    assert.equal(dReadJson.exists, true);
    assert.match(dReadJson.content, /- 完成接口设计\n- 完成 Docker 配置/);

    // Clipping from messy share text with tracking params -> cleaned URL saved
    const c1 = await fetch(`${baseUrl}/api/clipping`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url: "【必读好文】来看看这篇 https://example.com/article?utm_source=wechat&fbclid=123。",
      }),
    });
    assert.equal(c1.status, 201);
    const c1Json = (await c1.json()) as { action: string; path: string; url: string };
    assert.equal(c1Json.action, "created");
    assert.equal(c1Json.url, "https://example.com/article");
    assert.equal(c1Json.path, "Clippings/2026-11-29/Sample Clipped Article.md");
    const clipContent = store.files.get(c1Json.path)?.content ?? "";
    assert.match(clipContent, /url: "https:\/\/example\.com\/article"/);
    assert.match(clipContent, /topics:\nparent:/);

    // Same-day duplicate URL (with different tracking params) -> 200 action: "existing", NO -2.md created!
    const cDup = await fetch(`${baseUrl}/api/clipping`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url: "https://example.com/article?utm_medium=ios&spm=1001.20#section-2",
      }),
    });
    assert.equal(cDup.status, 200);
    const cDupJson = (await cDup.json()) as { action: string; path: string };
    assert.equal(cDupJson.action, "existing");
    assert.equal(cDupJson.path, "Clippings/2026-11-29/Sample Clipped Article.md");
    assert.equal(store.files.has("Clippings/2026-11-29/Sample Clipped Article-2.md"), false);

    // Different URL with same title -> creates -2.md
    const cDiff = await fetch(`${baseUrl}/api/clipping`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ url: "https://example.com/another-article" }),
    });
    assert.equal(cDiff.status, 201);
    const cDiffJson = (await cDiff.json()) as { action: string; path: string };
    assert.equal(cDiffJson.action, "created");
    assert.equal(cDiffJson.path, "Clippings/2026-11-29/Sample Clipped Article-2.md");

    // AI markdown passthrough mode (e.g. intranet doc or X thread): skips clipImpl network fetch completely!
    const fetchesBeforePassthrough = getClipFetchCount();
    const cAi = await fetch(`${baseUrl}/api/clipping`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        url: "https://wiki.corp.internal/arch/raft?utm_source=slack",
        author: ["Alice", "Bob"],
        published: "2026-11-28",
        description: "Raft 将共识问题拆分为选主与日志复制两个子问题。",
        tags: ["Raft", "Consensus"],
        markdown: "# Raft 共识机制\n\n> [!summary] 摘要\n> Raft 将共识问题拆分为选主与日志复制两个子问题。\n\n## 中文翻译\n\n完整中文译文。\n\n---\n\n## 原文\n\nFull internal article body.",
      }),
    });
    assert.equal(cAi.status, 201);
    assert.equal(getClipFetchCount(), fetchesBeforePassthrough, "Passthrough mode must not trigger server webpage fetch");
    const cAiJson = (await cAi.json()) as { path: string; title: string; url: string };
    assert.equal(cAiJson.title, "Raft 共识机制");
    assert.equal(cAiJson.url, "https://wiki.corp.internal/arch/raft");
    assert.equal(cAiJson.path, "Clippings/2026-11-29/Raft 共识机制.md");

    // Scoped recent inbox listing & single-file read
    const recentRes = await fetch(`${baseUrl}/api/recent?type=all&limit=5`, { headers: authHeaders });
    assert.equal(recentRes.status, 200);
    const recentJson = (await recentRes.json()) as { items: Array<{ kind: string; path: string }> };
    assert.ok(recentJson.items.some((i) => i.kind === "fleeting"));
    assert.ok(recentJson.items.some((i) => i.kind === "clipping"));
    assert.ok(recentJson.items.some((i) => i.kind === "daily"));

    const readOneRes = await fetch(
      `${baseUrl}/api/recent?readPath=${encodeURIComponent(cAiJson.path)}`,
      { headers: authHeaders },
    );
    assert.equal(readOneRes.status, 200);
    const readOneJson = (await readOneRes.json()) as { file: { frontmatter: { tags: string[] } } };
    assert.deepEqual(readOneJson.file.frontmatter.tags, ["Raft", "Consensus"]);

    // Attempting to read outside inbox whitelist (e.g. 30-知识库/) -> 403 PATH_NOT_ALLOWED
    const forbiddenRead = await fetch(
      `${baseUrl}/api/recent?readPath=${encodeURIComponent("30-知识库/Go/逃逸分析.md")}`,
      { headers: authHeaders },
    );
    assert.equal(forbiddenRead.status, 403);
  } finally {
    await close();
  }
});

test("MCP endpoint exposes the 6 AI-oriented tools with annotations, follows JSON-RPC headers, and masks internal errors", async () => {
  const { baseUrl, store, close } = await startTestServer("Asia/Tokyo");
  try {
    const mcpHeaders = {
      Authorization: "Bearer secret-token",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };

    // GET /mcp -> 405 with Allow: POST
    const getMcp = await fetch(`${baseUrl}/mcp`, {
      method: "GET",
      headers: { Authorization: "Bearer secret-token" },
    });
    assert.equal(getMcp.status, 405);
    assert.equal(getMcp.headers.get("allow"), "POST");

    // Malformed JSON on POST /mcp -> JSON-RPC -32700 Parse error
    const badJsonMcp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders,
      body: "{bad-json",
    });
    assert.equal(badJsonMcp.status, 400);
    const badJsonPayload = (await badJsonMcp.json()) as { error?: { code?: number } };
    assert.equal(badJsonPayload.error?.code, -32700);

    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      }),
    });
    assert.equal(initRes.status, 200);
    const initText = await initRes.text();
    assert.match(initText, /"instructions":/);
    assert.match(initText, /\[!summary\]/);
    assert.ok(!initText.includes("30-知识库"), "MCP instructions must not leak internal vault directories");
    assert.ok(!initText.includes("Categories/"), "MCP instructions must not leak internal Base paths");

    const listRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });
    assert.equal(listRes.status, 200);
    const listText = await listRes.text();
    for (const toolName of [
      "extract_url",
      "add_fleeting",
      "get_daily",
      "append_daily",
      "add_clipping",
      "list_recent_inbox",
    ]) {
      assert.match(listText, new RegExp(`"name":"${toolName}"`));
    }
    assert.match(listText, /"readOnlyHint":true/);
    assert.match(listText, /Asia\/Tokyo/);

    // Call extract_url via MCP (preview without writing to vault)
    const extractRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "extract_url",
          arguments: { url: "分享 https://example.com/post?utm_source=x" },
        },
      }),
    });
    assert.equal(extractRes.status, 200);
    assert.match(await extractRes.text(), /https:\/\/example\.com\/post/);
    assert.equal(store.files.size, 0, "extract_url must not write any files");

    // Call add_fleeting via MCP (18:45 in Asia/Tokyo)
    const callRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "add_fleeting",
          arguments: { content: "来自 MCP 的一条闪念", tags: ["MCP"] },
        },
      }),
    });
    assert.equal(callRes.status, 200);
    const callText = await callRes.text();
    assert.match(callText, /01-每日\/zk\/2026-11-29 1845\.md/);
    assert.ok(store.files.has("01-每日/zk/2026-11-29 1845.md"));

    // Unhandled internal error inside MCP tool must be masked, never leaking raw message
    store.throwUnhandledOnCreate = true;
    const errRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "add_fleeting",
          arguments: { content: "触发未预期异常" },
        },
      }),
    });
    assert.equal(errRes.status, 200);
    const errText = await errRes.text();
    assert.match(errText, /\[INTERNAL_ERROR\] Internal server error/);
    assert.ok(!errText.includes("secret-internal-stack-detail"));
  } finally {
    await close();
  }
});
