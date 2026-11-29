import assert from "node:assert/strict";
import test from "node:test";
import { AppError } from "../src/errors.js";
import { GitHubVaultStore } from "../src/github.js";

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
