import assert from "node:assert/strict";
import test from "node:test";
import { AppError } from "../src/errors.js";
import { assertAllowedDedupReadPath, GitHubVaultStore } from "../src/github.js";

const SAMPLE_DAILY_PATH = "01-每日/2026/11/2026-11-29.md";
const SAMPLE_FLEETING_PATH = "01-每日/zk/2026-11-29 1745.md";

test("GitHubVaultStore.getFile decodes base64, allows 0-byte file, and refuses non-base64 large files", async () => {
  const encoded = Buffer.from("# hello\n", "utf8").toString("base64");
  const storeOk = new GitHubVaultStore({
    token: "pat",
    owner: "o",
    repo: "r",
    branch: "main",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          type: "file",
          size: 8,
          path: SAMPLE_DAILY_PATH,
          sha: "sha-1",
          encoding: "base64",
          content: `${encoded.slice(0, 4)}\n${encoded.slice(4)}`,
        }),
        { status: 200 },
      ),
  });

  const file = await storeOk.getFile(SAMPLE_DAILY_PATH);
  assert.equal(file?.content, "# hello\n");
  assert.equal(file?.sha, "sha-1");

  // >1 MB GitHub response omits base64 content (encoding: "none", content: "") -> must NOT return ""
  const storeLarge = new GitHubVaultStore({
    token: "pat",
    owner: "o",
    repo: "r",
    branch: "main",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          type: "file",
          size: 1_500_000,
          path: SAMPLE_DAILY_PATH,
          sha: "sha-big",
          encoding: "none",
          content: "",
        }),
        { status: 200 },
      ),
  });

  await assert.rejects(
    () => storeLarge.getFile(SAMPLE_DAILY_PATH),
    (err: unknown) => err instanceof AppError && err.code === "GITHUB_FILE_TOO_LARGE",
  );

  // Network error -> 502 GITHUB_READ_ERROR (not uncaught TypeError)
  const storeNetErr = new GitHubVaultStore({
    token: "pat",
    owner: "o",
    repo: "r",
    branch: "main",
    fetchImpl: async () => {
      throw new TypeError("fetch failed");
    },
  });

  await assert.rejects(
    () => storeNetErr.getFile(SAMPLE_DAILY_PATH),
    (err: unknown) => err instanceof AppError && err.statusCode === 502 && err.code === "GITHUB_READ_ERROR",
  );
});

test("GitHubVaultStore distinguishes 422 existing-file vs non-retryable 422 and retries transient 409", async () => {
  let badBranchCalls = 0;
  const storeBadBranch = new GitHubVaultStore({
    token: "pat",
    owner: "o",
    repo: "r",
    branch: "nonexistent",
    fetchImpl: async () => {
      badBranchCalls++;
      return new Response(JSON.stringify({ message: "No commit found for the ref nonexistent" }), {
        status: 422,
      });
    },
  });

  await assert.rejects(
    () => storeBadBranch.createUniqueFile(SAMPLE_FLEETING_PATH, "body", "msg"),
    (err: unknown) => err instanceof AppError && err.statusCode === 502 && err.code === "GITHUB_WRITE_ERROR",
  );
  assert.equal(badBranchCalls, 1, "Non-existence 422 must fail immediately without 20 retries");

  // 422 sha wasn't supplied -> increments to -2.md; then transient 409 -> retries same -2.md and succeeds
  const calls: string[] = [];
  const storeRetry = new GitHubVaultStore({
    token: "pat",
    owner: "o",
    repo: "r",
    branch: "main",
    fetchImpl: async (input) => {
      const url = String(input);
      calls.push(url);
      if (calls.length === 1) {
        return new Response(JSON.stringify({ message: 'Invalid request.\n\n"sha" wasn\'t supplied.' }), {
          status: 422,
        });
      }
      if (calls.length === 2) {
        return new Response(JSON.stringify({ message: "reference update conflict" }), { status: 409 });
      }
      return new Response(
        JSON.stringify({
          content: { path: "01-每日/zk/2026-11-29 1745-2.md", sha: "sha-2" },
          commit: { sha: "commit-2" },
        }),
        { status: 201 },
      );
    },
  });

  const written = await storeRetry.createUniqueFile(SAMPLE_FLEETING_PATH, "body", "msg");
  assert.equal(written.path, "01-每日/zk/2026-11-29 1745-2.md");
  assert.equal(calls.length, 3);
  assert.match(calls[1], /1745-2\.md$/);
  assert.match(calls[2], /1745-2\.md$/);
});

test("GitHubVaultStore.listDir lists inbox directories, returns [] on 404, and blocks non-inbox dirs", async () => {
  let fetchCalled = false;
  const store = new GitHubVaultStore({
    token: "pat",
    owner: "o",
    repo: "r",
    branch: "main",
    fetchImpl: async (input) => {
      fetchCalled = true;
      const url = String(input);
      if (url.includes("01-%E6%AF%8F%E6%97%A5/zk")) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(
        JSON.stringify([
          { name: "2026-11-29", path: "Clippings/2026-11-29", type: "dir", sha: "d1" },
        ]),
        { status: 200 },
      );
    },
  });

  await assert.rejects(
    () => store.listDir("30-知识库"),
    (err: unknown) => err instanceof AppError && err.statusCode === 403 && err.code === "PATH_NOT_ALLOWED",
  );
  assert.equal(fetchCalled, false);

  assert.deepEqual(await store.listDir("01-每日/zk"), []);
  const dirs = await store.listDir("Clippings");
  assert.equal(dirs.length, 1);
  assert.equal(dirs[0].name, "2026-11-29");
});

test("GitHubVaultStore.searchDedupFiles and getDedupFile scope to Clippings and 00-临时 and enforce query/path bounds", async () => {
  assert.doesNotThrow(() => assertAllowedDedupReadPath("Clippings/2026-10-01/Go.md"));
  assert.doesNotThrow(() => assertAllowedDedupReadPath("Clippings/Old.md"));
  assert.doesNotThrow(() => assertAllowedDedupReadPath("00-临时/草稿.md"));
  assert.doesNotThrow(() => assertAllowedDedupReadPath("00-临时/子目录/文章.md"));
  for (const bad of [
    "30-知识库/Go/逃逸分析.md",
    "01-每日/zk/2026-11-29 1745.md",
    "00-临时/.hidden.md",
    "00-临时/.obsidian/a.md",
    "00-临时/image.png",
    "Clippings/../30-知识库/a.md",
    "/00-临时/a.md",
  ]) {
    assert.throws(() => assertAllowedDedupReadPath(bad), AppError, `Expected dedup path rejected: ${bad}`);
  }

  const seenUrls: string[] = [];
  const encodedBody = Buffer.from('---\ntitle: "旧文章"\nurl: "https://example.com/post"\n---\n\n正文\n', "utf8").toString(
    "base64",
  );
  const store = new GitHubVaultStore({
    token: "pat",
    owner: "o",
    repo: "r",
    branch: "main",
    fetchImpl: async (input) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes("/search/code?")) {
        return new Response(
          JSON.stringify({
            items: [
              { path: "00-临时/旧文章.md", html_url: "https://github.com/o/r/blob/main/00-临时/旧文章.md" },
              { path: "other/00-临时/伪装.md", html_url: "https://github.com/o/r/blob/main/other/00-临时/伪装.md" },
              { path: "00-临时/.hidden.md" },
              { path: "00-临时/readme.txt" },
              { path: "30-知识库/不应命中.md" },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          type: "file",
          size: 50,
          path: "00-临时/旧文章.md",
          sha: "sha-tmp",
          encoding: "base64",
          content: encodedBody,
          html_url: "https://github.com/o/r/blob/main/00-临时/旧文章.md",
        }),
        { status: 200 },
      );
    },
  });

  const hits = await store.searchDedupFiles(["example.com/post", "a=1"], "00-临时");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].path, "00-临时/旧文章.md");
  const parsedSearchUrl = new URL(seenUrls[0]);
  assert.equal(parsedSearchUrl.pathname, "/search/code");
  assert.equal(parsedSearchUrl.searchParams.get("q"), '"example.com/post" "a=1" repo:o/r path:00-临时');

  // Very long URL is safely truncated so total q <= 256 chars
  await store.searchDedupFiles([`example.com/${"a".repeat(300)}`], "Clippings");
  const longQuery = new URL(seenUrls[1]).searchParams.get("q") ?? "";
  assert.ok(longQuery.length <= 256, `Expected query <= 256 chars, got ${longQuery.length}`);
  assert.match(longQuery, /repo:o\/r path:Clippings$/);

  // getDedupFile reads 00-临时/*.md while getFile still rejects it
  const dedupFile = await store.getDedupFile("00-临时/旧文章.md");
  assert.equal(dedupFile?.path, "00-临时/旧文章.md");
  await assert.rejects(
    () => store.getFile("00-临时/旧文章.md"),
    (err: unknown) => err instanceof AppError && err.statusCode === 403 && err.code === "PATH_NOT_ALLOWED",
  );

  // Rate-limited / non-OK search throws 502 GITHUB_READ_ERROR
  const rateLimitedStore = new GitHubVaultStore({
    token: "pat",
    owner: "o",
    repo: "r",
    branch: "main",
    fetchImpl: async () => new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status: 403 }),
  });
  await assert.rejects(
    () => rateLimitedStore.searchDedupFiles(["example.com/post"], "Clippings"),
    (err: unknown) => err instanceof AppError && err.statusCode === 502 && err.code === "GITHUB_READ_ERROR",
  );
});
