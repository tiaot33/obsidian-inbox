import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  assertPublicHttpUrl,
  buildDedupSearchTerms,
  clipUrl,
  extractHttpUrl,
  isPrivateIp,
  normalizeUrlForDedup,
  parseDefuddleMarkdown,
  stripTrackingParams,
} from "../src/clipper.js";
import { AppError } from "../src/errors.js";
import { assertAllowedVaultDirPath, assertAllowedVaultPath } from "../src/github.js";

test("assertAllowedVaultPath only permits the three inbox directories", () => {
  assert.doesNotThrow(() => assertAllowedVaultPath("01-每日/zk/2026-11-29 1745.md"));
  assert.doesNotThrow(() => assertAllowedVaultPath("01-每日/zk/2026-11-29 1745-2.md"));
  assert.doesNotThrow(() => assertAllowedVaultPath("01-每日/2026/11/2026-11-29.md"));
  assert.doesNotThrow(() => assertAllowedVaultPath("Clippings/2026-11-29/Go Escape Analysis.md"));

  const disallowed = [
    "30-知识库/Go/逃逸分析.md",
    "00-临时/草稿.md",
    "Templates/闪念模板.md",
    "_meta/工作流文件规划.md",
    "AGENTS.md",
    "01-每日/zk/../../AGENTS.md",
    "Clippings/2026-11-29/.hidden.md",
    "Clippings/nested/2026-11-29/a.md",
    "/01-每日/zk/2026-11-29 1745.md",
  ];

  for (const p of disallowed) {
    assert.throws(() => assertAllowedVaultPath(p), AppError, `Expected path to be rejected: ${p}`);
  }

  assert.doesNotThrow(() => assertAllowedVaultDirPath("01-每日/zk"));
  assert.doesNotThrow(() => assertAllowedVaultDirPath("01-每日/2026/11"));
  assert.doesNotThrow(() => assertAllowedVaultDirPath("Clippings"));
  assert.doesNotThrow(() => assertAllowedVaultDirPath("Clippings/2026-11-29"));
  for (const badDir of ["", "30-知识库", "30-知识库/Go", "Templates", "Clippings/../30-知识库", "/Clippings"]) {
    assert.throws(() => assertAllowedVaultDirPath(badDir), AppError, `Expected dir to be rejected: ${badDir}`);
  }
});

test("extractHttpUrl, stripTrackingParams, and YAML parseDefuddleMarkdown handle share text and multiline scalars", () => {
  assert.equal(
    extractHttpUrl("【好文分享】来看看这篇（强烈推荐 https://en.wikipedia.org/wiki/Go_(programming_language))。"),
    "https://en.wikipedia.org/wiki/Go_(programming_language)",
  );

  // Global tracking params stripped; normal ?s=search preserved on regular sites
  assert.equal(
    stripTrackingParams("https://example.com/search?s=golang&utm_source=telegram&fbclid=abc&spm=1001.20#top"),
    "https://example.com/search?s=golang#top",
  );

  // Twitter/X strips ?s=20&t=... share params
  assert.equal(
    stripTrackingParams("https://x.com/karpathy/status/12345?s=20&t=xyz&utm_medium=ios"),
    "https://x.com/karpathy/status/12345",
  );

  // Dedup normalization sorts query params, strips tracking/hash/trailing slash
  assert.equal(
    normalizeUrlForDedup("https://example.com/post/?b=2&utm_source=x&a=1#sec"),
    normalizeUrlForDedup("https://example.com/post?a=1&b=2"),
  );
  assert.deepEqual(
    buildDedupSearchTerms("https://example.com/post/?b=2&utm_source=x&a=1#sec"),
    ["example.com/post", "a=1", "b=2"],
  );
  assert.deepEqual(buildDedupSearchTerms("https://example.com/"), ["example.com"]);

  // Multiline block scalar, colons inside indented lines, and YAML list authors
  const multilineMd = [
    "---",
    "title: Deep Dive into Raft",
    "author:",
    "  - Diego Ongaro",
    "  - John Ousterhout",
    "published: 2026-04-17",
    "source: https://raft.github.io/paper?utm_source=hn&gclid=999",
    "description: |",
    "  第一行：共识算法核心拆分",
    "  Note: leader election at 10:30",
    "word_count: 512",
    "---",
    "",
    "# Deep Dive into Raft",
    "",
    "Raft separates leader election, log replication, and safety.",
  ].join("\n");

  const parsed = parseDefuddleMarkdown(multilineMd, new URL("https://raft.github.io/fallback"));
  assert.ok(parsed);
  assert.equal(parsed.url, "https://raft.github.io/paper");
  assert.equal(parsed.author, "Diego Ongaro, John Ousterhout");
  assert.equal(parsed.description, "第一行：共识算法核心拆分\nNote: leader election at 10:30");
  assert.equal(parsed.wordCount, 512);
});

test("assertPublicHttpUrl and isPrivateIp block IPv4, IPv4-mapped IPv6, NAT64, non-canonical IPv6, and trailing-dot internal domains", async () => {
  const blockedUrls = [
    "file:///etc/passwd",
    "ftp://example.com/a.txt",
    "http://localhost:3000/secret",
    "http://localhost.:3000/secret",
    "http://metadata.google.internal./computeMetadata/v1/",
    "http://127.0.0.1/admin",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.5/internal",
    "http://100.64.0.1/",
    "http://192.168.1.1/",
    "http://[::1]/",
    "http://[::ffff:127.0.0.1]:3000/health",
    "http://[::ffff:169.254.169.254]/latest/meta-data/",
    "http://[::ffff:10.0.0.1]/",
    "http://[::127.0.0.1]/",
    "http://[64:ff9b::127.0.0.1]/",
    "http://[fd00::1]/",
    "http://[fe80::1]/",
    "https://user:pass@example.com/",
  ];

  for (const u of blockedUrls) {
    await assert.rejects(() => assertPublicHttpUrl(u), AppError, `Expected URL to be blocked: ${u}`);
  }

  assert.equal(isPrivateIp("0:0:0:0:0:0:0:1"), true);
  assert.equal(isPrivateIp("::ffff:0:127.0.0.1"), true);
  assert.equal(isPrivateIp("93.184.216.34"), false);
  assert.equal(isPrivateIp("::ffff:93.184.216.34"), false);

  await assert.rejects(
    () =>
      assertPublicHttpUrl("https://rebind.example.com/", async () => [
        { address: "127.0.0.1", family: 4 },
      ]),
    AppError,
  );
});

test("clipUrl prefers Web Defuddle (defuddle.md) and falls back to local npm defuddle on failure", async () => {
  const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
  const webMarkdown = [
    "---",
    'title: "Use the \\"saw\\", fear C:\\tools"',
    'author: "Steph Ango"',
    "published: 2025-10-20T00:00:00+00:00",
    'source: "https://example.com/saw"',
    'description: "It is hard to make a saw that cuts trees."',
    "word_count: 143",
    "---",
    "",
    "When I learned to use a table saw, my teacher impressed upon me that the machine wants to cut fingers. Powerful tools can do powerful things.",
  ].join("\n");

  const parsedStandalone = parseDefuddleMarkdown(webMarkdown, new URL("https://example.com/fallback"));
  assert.equal(parsedStandalone?.title, 'Use the "saw", fear C:\\tools');

  // 1. Primary Web Defuddle succeeds -> origin URL must never be fetched locally
  const requestedUrls: string[] = [];
  const webFirstFetch: typeof globalThis.fetch = async (input) => {
    const u = String(input);
    requestedUrls.push(u);
    if (u.startsWith("https://defuddle.md/")) {
      return new Response(webMarkdown, {
        status: 200,
        headers: { "content-type": "text/markdown; charset=utf-8" },
      });
    }
    throw new Error("Should not call origin URL when Web Defuddle succeeds");
  };

  const fromWeb = await clipUrl("https://example.com/saw#intro", {
    timeoutMs: 5000,
    minContentLength: 50,
    fetchImpl: webFirstFetch,
    lookupImpl: publicLookup,
  });

  assert.deepEqual(requestedUrls, ["https://defuddle.md/https://example.com/saw"]);
  assert.equal(fromWeb.title, 'Use the "saw", fear C:\\tools');
  assert.equal(fromWeb.author, "Steph Ango");
  assert.equal(fromWeb.published, "2025-10-20T00:00:00+00:00");
  assert.equal(fromWeb.wordCount, 143);
  assert.match(fromWeb.markdown, /Powerful tools can do powerful things/);

  // 2. Web Defuddle rate-limited (429) -> automatically falls back to local npm defuddle
  const fallbackUrls: string[] = [];
  const fallbackFetch: typeof globalThis.fetch = async (input) => {
    const u = String(input);
    fallbackUrls.push(u);
    if (u.startsWith("https://defuddle.md/")) {
      return new Response("Too Many Requests", { status: 429, headers: { "content-type": "text/plain" } });
    }
    return new Response(
      `<!doctype html><html><head><title>Fallback Article</title></head><body><article><h1>Fallback Article</h1><p>This full article body was extracted locally by npm defuddle after web defuddle returned 429.</p></article></body></html>`,
      { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
    );
  };

  const fromFallback = await clipUrl("https://example.com/fallback-post", {
    timeoutMs: 5000,
    minContentLength: 50,
    fetchImpl: fallbackFetch,
    lookupImpl: publicLookup,
  });

  assert.deepEqual(fallbackUrls, [
    "https://defuddle.md/https://example.com/fallback-post",
    "https://example.com/fallback-post",
  ]);
  assert.equal(fromFallback.title, "Fallback Article");
  assert.match(fromFallback.markdown, /extracted locally by npm defuddle/);

  // 3. Private URL must be rejected before ever calling Web Defuddle
  let webCalledForPrivate = false;
  await assert.rejects(
    () =>
      clipUrl("http://[::ffff:127.0.0.1]/admin", {
        timeoutMs: 5000,
        minContentLength: 50,
        fetchImpl: async () => {
          webCalledForPrivate = true;
          return new Response(webMarkdown, { status: 200, headers: { "content-type": "text/markdown" } });
        },
        lookupImpl: publicLookup,
      }),
    (err: unknown) => err instanceof AppError && err.code === "DISALLOWED_URL",
  );
  assert.equal(webCalledForPrivate, false);
});

test("clipUrl extracts clean Markdown, enforces SSRF at socket lookup, limits size/redirects, and maps stream errors to 502", async () => {
  const sampleHtml = `<!doctype html>
    <html lang="en">
      <head>
        <title>Understanding Escape Analysis in Go</title>
        <meta name="author" content="Jane Doe" />
        <meta name="description" content="A practical look at stack vs heap allocation in Go." />
        <meta property="article:published_time" content="2026-11-01" />
      </head>
      <body>
        <article>
          <h1>Understanding Escape Analysis in Go</h1>
          <p>Escape analysis is a compiler pass that determines whether a variable can safely live on the stack or must escape to the heap.</p>
          <p>Keeping short-lived objects on the stack reduces garbage collection pressure and improves cache locality in high-throughput services.</p>
        </article>
      </body>
    </html>`;

  const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
  const mockFetch: typeof globalThis.fetch = async () =>
    new Response(sampleHtml, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });

  const article = await clipUrl("https://example.com/go-escape", {
    timeoutMs: 5000,
    minContentLength: 50,
    fetchImpl: mockFetch,
    lookupImpl: publicLookup,
  });

  assert.equal(article.title, "Understanding Escape Analysis in Go");
  assert.equal(article.author, "Jane Doe");
  assert.equal(article.published, "2026-11-01");
  assert.match(article.markdown, /Escape analysis is a compiler pass/);

  // Default pinned transport (no fetchImpl) resolves DNS once at socket connect and blocks private IPs
  const localSrv = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(sampleHtml);
  });
  await new Promise<void>((resolve) => localSrv.listen(0, "127.0.0.1", resolve));
  const { port } = localSrv.address() as AddressInfo;
  try {
    let lookupCount = 0;
    await assert.rejects(
      () =>
        clipUrl(`http://rebind.example.com:${port}/post`, {
          timeoutMs: 3000,
          minContentLength: 20,
          webDefuddleBaseUrl: "",
          lookupImpl: async () => {
            lookupCount++;
            return [{ address: "127.0.0.1", family: 4 }];
          },
        }),
      (err: unknown) => err instanceof AppError && err.code === "DISALLOWED_URL",
    );
    assert.equal(lookupCount, 1, "Socket-level pinned lookup must run exactly once");
  } finally {
    await new Promise<void>((resolve) => localSrv.close(() => resolve()));
  }

  // Redirect to private IP must be blocked
  const redirectFetch: typeof globalThis.fetch = async () =>
    new Response(null, {
      status: 302,
      headers: { location: "http://[::ffff:127.0.0.1]:8080/internal" },
    });

  await assert.rejects(
    () =>
      clipUrl("https://example.com/redir", {
        timeoutMs: 5000,
        minContentLength: 50,
        fetchImpl: redirectFetch,
        lookupImpl: publicLookup,
      }),
    (err: unknown) => err instanceof AppError && err.code === "DISALLOWED_URL",
  );

  // Too many redirects (> 5)
  const infiniteRedirFetch: typeof globalThis.fetch = async () =>
    new Response(null, {
      status: 302,
      headers: { location: "https://example.com/loop" },
    });

  await assert.rejects(
    () =>
      clipUrl("https://example.com/loop", {
        timeoutMs: 5000,
        minContentLength: 50,
        fetchImpl: infiniteRedirFetch,
        lookupImpl: publicLookup,
      }),
    (err: unknown) => err instanceof AppError && err.code === "TOO_MANY_REDIRECTS",
  );

  // Streaming oversized response -> 422 CONTENT_TOO_LARGE
  const hugeStreamFetch: typeof globalThis.fetch = async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1024));
        controller.enqueue(new Uint8Array(1024));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/html" } });
  };

  await assert.rejects(
    () =>
      clipUrl("https://example.com/huge", {
        timeoutMs: 5000,
        minContentLength: 10,
        maxBytes: 1500,
        fetchImpl: hugeStreamFetch,
        lookupImpl: publicLookup,
      }),
    (err: unknown) => err instanceof AppError && err.code === "CONTENT_TOO_LARGE",
  );

  // Mid-stream timeout/abort -> 502 FETCH_FAILED (not uncaught DOMException)
  const abortedStreamFetch: typeof globalThis.fetch = async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("<html>partial"));
        controller.error(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/html" } });
  };

  await assert.rejects(
    () =>
      clipUrl("https://example.com/slow", {
        timeoutMs: 500,
        minContentLength: 10,
        fetchImpl: abortedStreamFetch,
        lookupImpl: publicLookup,
      }),
    (err: unknown) => err instanceof AppError && err.statusCode === 502 && err.code === "FETCH_FAILED",
  );

  // Short / login-wall page must be refused
  const shortFetch: typeof globalThis.fetch = async () =>
    new Response("<html><body><p>Please log in.</p></body></html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    });

  await assert.rejects(
    () =>
      clipUrl("https://example.com/login-wall", {
        timeoutMs: 5000,
        minContentLength: 80,
        fetchImpl: shortFetch,
        lookupImpl: publicLookup,
      }),
    (err: unknown) => err instanceof AppError && err.code === "EXTRACTION_TOO_SHORT",
  );
});
