import { AppError } from "./errors.js";

const FLEETING_PATH_RE = /^01-每日\/zk\/\d{4}-\d{2}-\d{2} \d{4}(?:-\d+)?\.md$/;
const DAILY_PATH_RE = /^01-每日\/\d{4}\/\d{2}\/\d{4}-\d{2}-\d{2}\.md$/;
const CLIPPING_PATH_RE = /^Clippings\/\d{4}-\d{2}-\d{2}\/[^/\\]+\.md$/;
const DEDUP_READ_PATH_RE = /^(?:Clippings|00-临时)\/(?:[^/\\]+\/)*[^/\\]+\.md$/;
const ALLOWED_DIR_PATH_RE =
  /^(?:01-每日\/zk|01-每日(?:\/\d{4}(?:\/\d{2})?)?|Clippings(?:\/\d{4}-\d{2}-\d{2})?)$/;
const DEFAULT_GITHUB_TIMEOUT_MS = 15_000;
const MAX_CODE_SEARCH_QUERY_LEN = 256;

export const DEDUP_SEARCH_SCOPES = ["Clippings", "00-临时"] as const;
export type DedupSearchScope = (typeof DEDUP_SEARCH_SCOPES)[number];

export function assertAllowedDedupReadPath(filePath: string): void {
  if (
    !filePath ||
    filePath.startsWith("/") ||
    filePath.includes("..") ||
    filePath.includes("\\") ||
    /[\x00-\x1f\x7f]/.test(filePath)
  ) {
    throw new AppError(400, "INVALID_PATH", `Disallowed dedup path: ${filePath}`);
  }

  if (!DEDUP_READ_PATH_RE.test(filePath)) {
    throw new AppError(403, "PATH_NOT_ALLOWED", `Path outside allowed dedup directories: ${filePath}`);
  }

  const segments = filePath.split("/");
  if (segments.some((seg) => !seg || seg.startsWith("."))) {
    throw new AppError(400, "INVALID_PATH", `Hidden path segment not allowed: ${filePath}`);
  }
}

export function assertAllowedVaultDirPath(dirPath: string): void {
  if (
    !dirPath ||
    dirPath.startsWith("/") ||
    dirPath.endsWith("/") ||
    dirPath.includes("..") ||
    dirPath.includes("\\") ||
    /[\x00-\x1f\x7f]/.test(dirPath)
  ) {
    throw new AppError(400, "INVALID_PATH", `Disallowed vault directory path: ${dirPath}`);
  }

  if (!ALLOWED_DIR_PATH_RE.test(dirPath)) {
    throw new AppError(403, "PATH_NOT_ALLOWED", `Directory outside allowed inbox directories: ${dirPath}`);
  }
}

export function assertAllowedVaultPath(filePath: string): void {
  if (
    !filePath ||
    filePath.startsWith("/") ||
    filePath.includes("..") ||
    filePath.includes("\\") ||
    /[\x00-\x1f\x7f]/.test(filePath)
  ) {
    throw new AppError(400, "INVALID_PATH", `Disallowed vault path: ${filePath}`);
  }

  const allowed =
    FLEETING_PATH_RE.test(filePath) ||
    DAILY_PATH_RE.test(filePath) ||
    CLIPPING_PATH_RE.test(filePath);

  if (!allowed) {
    throw new AppError(403, "PATH_NOT_ALLOWED", `Path outside allowed inbox directories: ${filePath}`);
  }

  if (CLIPPING_PATH_RE.test(filePath)) {
    const filename = filePath.slice(filePath.lastIndexOf("/") + 1);
    if (filename.startsWith(".")) {
      throw new AppError(400, "INVALID_PATH", `Hidden filename not allowed: ${filePath}`);
    }
  }
}

export interface VaultFile {
  path: string;
  sha: string;
  content: string;
  htmlUrl?: string;
}

export interface VaultDirEntry {
  name: string;
  path: string;
  type: "file" | "dir";
  sha: string;
  size?: number;
  htmlUrl?: string;
}

export interface WriteResult {
  path: string;
  sha: string;
  commitSha?: string;
  htmlUrl?: string;
}

export interface VaultSearchHit {
  path: string;
  htmlUrl?: string;
}

export interface VaultStore {
  getFile(filePath: string): Promise<VaultFile | null>;
  getDedupFile(filePath: string): Promise<VaultFile | null>;
  searchDedupFiles(terms: string[], scope: DedupSearchScope): Promise<VaultSearchHit[]>;
  listDir(dirPath: string): Promise<VaultDirEntry[]>;
  createFile(filePath: string, content: string, message: string): Promise<WriteResult>;
  updateFile(filePath: string, content: string, sha: string, message: string): Promise<WriteResult>;
  createUniqueFile(basePath: string, content: string, message: string, maxAttempts?: number): Promise<WriteResult>;
}

export interface GitHubVaultOptions {
  token: string;
  owner: string;
  repo: string;
  branch: string;
  apiBaseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof globalThis.fetch;
}

function encodeRepoPath(filePath: string): string {
  return filePath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export function withNumericSuffix(filePath: string, attempt: number): string {
  if (attempt <= 1) return filePath;
  if (!filePath.endsWith(".md")) {
    return `${filePath}-${attempt}`;
  }
  return `${filePath.slice(0, -3)}-${attempt}.md`;
}

function isFileAlreadyExists422(detail: string): boolean {
  const unescaped = detail.replace(/\\"/g, '"');
  return /"?sha"?\s+wasn't\s+supplied/i.test(unescaped);
}

function truncateCodeSearchTerm(raw: string, maxLen: number): string {
  const cleaned = raw.replace(/["\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned || maxLen <= 0) return "";
  if (cleaned.length <= maxLen) return cleaned;
  let out = "";
  for (const ch of cleaned) {
    if (out.length + ch.length > maxLen) break;
    out += ch;
  }
  return out.trim();
}

export class GitHubVaultStore implements VaultStore {
  private readonly token: string;
  private readonly owner: string;
  private readonly repo: string;
  private readonly branch: string;
  private readonly apiBaseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: GitHubVaultOptions) {
    this.token = options.token;
    this.owner = options.owner;
    this.repo = options.repo;
    this.branch = options.branch;
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_GITHUB_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  private headers(): Record<string, string> {
    return {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${this.token}`,
      "User-Agent": "obsidian-inbox/1.0",
      "X-GitHub-Api-Version": "2022-11-28",
    };
  }

  private contentsUrl(filePath: string): string {
    return `${this.apiBaseUrl}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/contents/${encodeRepoPath(filePath)}`;
  }

  private async request(
    url: string,
    init: RequestInit,
    errorCode: "GITHUB_READ_ERROR" | "GITHUB_WRITE_ERROR",
  ): Promise<Response> {
    try {
      return await this.fetchImpl(url, {
        ...init,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      if (err instanceof AppError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[obsidian-inbox] ${errorCode} network failure:`, msg);
      throw new AppError(502, errorCode, `GitHub API request failed: ${msg}`);
    }
  }

  async getFile(filePath: string): Promise<VaultFile | null> {
    assertAllowedVaultPath(filePath);
    return this.readFileByPath(filePath);
  }

  async getDedupFile(filePath: string): Promise<VaultFile | null> {
    assertAllowedDedupReadPath(filePath);
    return this.readFileByPath(filePath);
  }

  async searchDedupFiles(terms: string[], scope: DedupSearchScope): Promise<VaultSearchHit[]> {
    if (!DEDUP_SEARCH_SCOPES.includes(scope)) {
      throw new AppError(403, "PATH_NOT_ALLOWED", `Disallowed dedup search scope: ${String(scope)}`);
    }

    const qualifiers = `repo:${this.owner}/${this.repo} path:${scope}`;
    const maxTermsBudget = MAX_CODE_SEARCH_QUERY_LEN - qualifiers.length - 1; // space before qualifiers
    const quotedTerms: string[] = [];
    let usedLen = 0;

    for (const rawTerm of terms) {
      const remaining = maxTermsBudget - usedLen - (quotedTerms.length > 0 ? 1 : 0) - 2; // space + quotes
      if (remaining <= 0) break;
      const clean = truncateCodeSearchTerm(rawTerm, remaining);
      if (!clean) continue;
      if (quotedTerms.length > 0 && clean.length < rawTerm.trim().length) {
        // Skip secondary query-param terms that cannot fit intact
        continue;
      }
      quotedTerms.push(`"${clean}"`);
      usedLen += (quotedTerms.length > 1 ? 1 : 0) + clean.length + 2;
    }

    if (quotedTerms.length === 0) {
      return [];
    }

    const params = new URLSearchParams({
      q: `${quotedTerms.join(" ")} ${qualifiers}`,
      per_page: "10",
    });
    const url = `${this.apiBaseUrl}/search/code?${params.toString()}`;
    const res = await this.request(
      url,
      {
        method: "GET",
        headers: this.headers(),
      },
      "GITHUB_READ_ERROR",
    );

    if (!res.ok) {
      const detail = await safeReadText(res);
      console.error(`[obsidian-inbox] GitHub code search failed (${res.status}) for scope ${scope}:`, detail);
      throw new AppError(502, "GITHUB_READ_ERROR", `GitHub code search failed with HTTP ${res.status}`);
    }

    const data = (await res.json()) as {
      items?: Array<{ path?: unknown; html_url?: unknown }>;
    };
    const prefix = `${scope}/`;
    const hits: VaultSearchHit[] = [];

    for (const item of data.items ?? []) {
      if (typeof item.path !== "string" || !item.path.startsWith(prefix)) continue;
      try {
        assertAllowedDedupReadPath(item.path);
      } catch {
        continue;
      }
      hits.push({
        path: item.path,
        htmlUrl: typeof item.html_url === "string" ? item.html_url : undefined,
      });
    }

    return hits;
  }

  private async readFileByPath(filePath: string): Promise<VaultFile | null> {
    const url = `${this.contentsUrl(filePath)}?ref=${encodeURIComponent(this.branch)}`;
    const res = await this.request(
      url,
      {
        method: "GET",
        headers: this.headers(),
      },
      "GITHUB_READ_ERROR",
    );

    if (res.status === 404) {
      return null;
    }

    if (!res.ok) {
      const detail = await safeReadText(res);
      console.error(`[obsidian-inbox] GitHub read failed (${res.status}) for ${filePath}:`, detail);
      throw new AppError(502, "GITHUB_READ_ERROR", `GitHub read failed with HTTP ${res.status}`);
    }

    const data = (await res.json()) as {
      type?: string;
      size?: number;
      path: string;
      sha: string;
      content?: string;
      encoding?: string;
      html_url?: string;
    };

    if (data.type && data.type !== "file") {
      throw new AppError(409, "GITHUB_NOT_A_FILE", `Expected a file at ${filePath}, got ${data.type}`);
    }

    let rawContent: string;
    if (data.encoding === "base64" && typeof data.content === "string") {
      rawContent = Buffer.from(data.content.replace(/\s+/g, ""), "base64").toString("utf8");
    } else if (data.size === 0 && (data.content === "" || data.content === undefined)) {
      rawContent = "";
    } else {
      throw new AppError(
        422,
        "GITHUB_FILE_TOO_LARGE",
        `Refused to read ${filePath}: unsupported GitHub content encoding (${data.encoding ?? "missing"})`,
      );
    }

    return {
      path: data.path,
      sha: data.sha,
      content: rawContent,
      htmlUrl: data.html_url,
    };
  }

  async listDir(dirPath: string): Promise<VaultDirEntry[]> {
    assertAllowedVaultDirPath(dirPath);
    const url = `${this.contentsUrl(dirPath)}?ref=${encodeURIComponent(this.branch)}`;
    const res = await this.request(
      url,
      {
        method: "GET",
        headers: this.headers(),
      },
      "GITHUB_READ_ERROR",
    );

    if (res.status === 404) {
      return [];
    }

    if (!res.ok) {
      const detail = await safeReadText(res);
      console.error(`[obsidian-inbox] GitHub listDir failed (${res.status}) for ${dirPath}:`, detail);
      throw new AppError(502, "GITHUB_READ_ERROR", `GitHub directory read failed with HTTP ${res.status}`);
    }

    const data = (await res.json()) as unknown;
    if (!Array.isArray(data)) {
      throw new AppError(409, "GITHUB_NOT_A_DIR", `Expected a directory at ${dirPath}`);
    }

    const entries: VaultDirEntry[] = [];
    for (const item of data) {
      if (!item || typeof item !== "object") continue;
      const rec = item as {
        name?: unknown;
        path?: unknown;
        type?: unknown;
        sha?: unknown;
        size?: unknown;
        html_url?: unknown;
      };
      if (typeof rec.name !== "string" || typeof rec.path !== "string") continue;
      if (rec.type !== "file" && rec.type !== "dir") continue;
      entries.push({
        name: rec.name,
        path: rec.path,
        type: rec.type,
        sha: typeof rec.sha === "string" ? rec.sha : "",
        size: typeof rec.size === "number" ? rec.size : undefined,
        htmlUrl: typeof rec.html_url === "string" ? rec.html_url : undefined,
      });
    }
    return entries;
  }

  async createFile(filePath: string, content: string, message: string): Promise<WriteResult> {
    assertAllowedVaultPath(filePath);
    const res = await this.request(
      this.contentsUrl(filePath),
      {
        method: "PUT",
        headers: {
          ...this.headers(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          message,
          content: Buffer.from(content, "utf8").toString("base64"),
          branch: this.branch,
        }),
      },
      "GITHUB_WRITE_ERROR",
    );

    if (res.status === 409) {
      throw new AppError(409, "CONFLICT", `Concurrent branch update conflict while creating ${filePath}`);
    }

    if (res.status === 422) {
      const detail = await safeReadText(res);
      if (isFileAlreadyExists422(detail)) {
        throw new AppError(409, "FILE_ALREADY_EXISTS", `File already exists: ${filePath}`);
      }
      console.error(`[obsidian-inbox] GitHub create rejected (422) for ${filePath}:`, detail);
      throw new AppError(502, "GITHUB_WRITE_ERROR", `GitHub rejected file creation with HTTP 422`);
    }

    if (!res.ok) {
      const detail = await safeReadText(res);
      console.error(`[obsidian-inbox] GitHub create failed (${res.status}) for ${filePath}:`, detail);
      throw new AppError(502, "GITHUB_WRITE_ERROR", `GitHub create failed with HTTP ${res.status}`);
    }

    const data = (await res.json()) as {
      content?: { path?: string; sha?: string; html_url?: string };
      commit?: { sha?: string };
    };

    return {
      path: data.content?.path ?? filePath,
      sha: data.content?.sha ?? "",
      commitSha: data.commit?.sha,
      htmlUrl: data.content?.html_url,
    };
  }

  async updateFile(filePath: string, content: string, sha: string, message: string): Promise<WriteResult> {
    assertAllowedVaultPath(filePath);
    if (!sha) {
      throw new AppError(400, "MISSING_SHA", "Updating an existing file requires sha");
    }

    const res = await this.request(
      this.contentsUrl(filePath),
      {
        method: "PUT",
        headers: {
          ...this.headers(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          message,
          content: Buffer.from(content, "utf8").toString("base64"),
          sha,
          branch: this.branch,
        }),
      },
      "GITHUB_WRITE_ERROR",
    );

    if (res.status === 409) {
      throw new AppError(409, "CONFLICT", `Concurrent modification conflict on ${filePath}`);
    }

    if (!res.ok) {
      const detail = await safeReadText(res);
      console.error(`[obsidian-inbox] GitHub update failed (${res.status}) for ${filePath}:`, detail);
      throw new AppError(502, "GITHUB_WRITE_ERROR", `GitHub update failed with HTTP ${res.status}`);
    }

    const data = (await res.json()) as {
      content?: { path?: string; sha?: string; html_url?: string };
      commit?: { sha?: string };
    };

    return {
      path: data.content?.path ?? filePath,
      sha: data.content?.sha ?? "",
      commitSha: data.commit?.sha,
      htmlUrl: data.content?.html_url,
    };
  }

  async createUniqueFile(
    basePath: string,
    content: string,
    message: string,
    maxAttempts = 20,
  ): Promise<WriteResult> {
    let attempt = 1;
    let conflictRetries = 0;

    while (attempt <= maxAttempts) {
      const candidatePath = withNumericSuffix(basePath, attempt);
      try {
        return await this.createFile(candidatePath, content, message);
      } catch (err) {
        if (err instanceof AppError && err.code === "CONFLICT" && conflictRetries < 2) {
          conflictRetries++;
          continue;
        }
        if (err instanceof AppError && err.code === "FILE_ALREADY_EXISTS" && attempt < maxAttempts) {
          attempt++;
          conflictRetries = 0;
          continue;
        }
        throw err;
      }
    }
    throw new AppError(409, "FILE_ALREADY_EXISTS", `Could not find unique filename for ${basePath}`);
  }
}

async function safeReadText(res: Response): Promise<string> {
  try {
    const text = await res.text();
    return text.slice(0, 500);
  } catch {
    return "";
  }
}
