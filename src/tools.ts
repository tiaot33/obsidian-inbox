import { z } from "zod";
import {
  buildDedupSearchTerms,
  clipUrl,
  normalizeHttpUrl,
  normalizeUrlForDedup,
  stripTrackingParams,
  type ClippedArticle,
  type ClipperOptions,
} from "./clipper.js";
import { AppError } from "./errors.js";
import {
  appendToDailyNote,
  createDailyNote,
  formatClippingNote,
  formatFleetingNote,
  getDailyNotePath,
  parseNoteFrontmatter,
} from "./formatter.js";
import {
  DEDUP_SEARCH_SCOPES,
  withNumericSuffix,
  type VaultFile,
  type VaultSearchHit,
  type VaultStore,
} from "./github.js";

const tagArraySchema = z.array(z.string().trim().min(1).max(60)).max(20).optional();

export const extractUrlInputSchema = z.object({
  url: z.string().trim().min(1, "url cannot be empty").max(4096, "url too long"),
});

export const fleetingInputSchema = z.object({
  content: z.string().trim().min(1, "content cannot be empty").max(20000, "content too long"),
  title: z.string().trim().max(200, "title too long").optional(),
  description: z.string().trim().max(500, "description too long").optional(),
  tags: tagArraySchema,
});

export const dailyInputSchema = z.object({
  content: z.string().trim().min(1, "content cannot be empty").max(10000, "content too long"),
  date: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD")
    .optional(),
});

export const getDailyInputSchema = z.object({
  date: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD")
    .optional(),
});

export const clippingInputSchema = z.object({
  url: z.string().trim().min(1, "url cannot be empty").max(4096, "url too long"),
  title: z.string().trim().max(200, "title too long").optional(),
  markdown: z.string().trim().min(1, "markdown cannot be empty").max(300000, "markdown too long").optional(),
  author: z
    .union([
      z.string().trim().max(500, "author too long"),
      z.array(z.string().trim().min(1).max(100)).max(20),
    ])
    .optional(),
  published: z.string().trim().max(100, "published too long").optional(),
  description: z.string().trim().max(1000, "description too long").optional(),
  tags: tagArraySchema,
});

export const listRecentInputSchema = z.object({
  type: z.enum(["all", "fleeting", "clippings", "daily"]).optional().default("all"),
  limit: z.number().int().min(1).max(30).optional().default(10),
  readPath: z.string().trim().min(1).max(500).optional(),
});

export type ExtractUrlInput = z.infer<typeof extractUrlInputSchema>;
export type FleetingInput = z.infer<typeof fleetingInputSchema>;
export type DailyInput = z.infer<typeof dailyInputSchema>;
export type GetDailyInput = z.infer<typeof getDailyInputSchema>;
export type ClippingInput = z.infer<typeof clippingInputSchema>;
export type ListRecentInput = z.input<typeof listRecentInputSchema>;

export interface FleetingResult {
  action: "created";
  path: string;
  title: string;
  commitSha?: string;
  htmlUrl?: string;
}

export interface DailyResult {
  action: "created" | "appended";
  path: string;
  date: string;
  commitSha?: string;
  htmlUrl?: string;
}

export interface GetDailyResult {
  exists: boolean;
  date: string;
  path: string;
  content: string | null;
  htmlUrl?: string;
}

export interface ClippingResult {
  action: "created" | "existing";
  path: string;
  title: string;
  url: string;
  wordCount: number;
  commitSha?: string;
  htmlUrl?: string;
}

export interface RecentInboxItem {
  kind: "fleeting" | "clipping" | "daily";
  path: string;
  name: string;
  htmlUrl?: string;
}

export interface ReadInboxFileResult {
  path: string;
  frontmatter: Record<string, unknown> | null;
  content: string;
  htmlUrl?: string;
}

export interface ListRecentResult {
  items: RecentInboxItem[];
  file?: ReadInboxFileResult | null;
}

export interface InboxServiceDeps {
  store: VaultStore;
  timeZone: string;
  clipperOptions: ClipperOptions;
  now?: () => Date;
  clipImpl?: (url: string, options: ClipperOptions) => Promise<ClippedArticle>;
}

function extractFirstHeadingTitle(markdown: string): string | undefined {
  const match = /^#\s+(.+)$/m.exec(markdown);
  if (!match) return undefined;
  const heading = match[1].trim().slice(0, 200).trim();
  return heading || undefined;
}

function estimateWordCount(markdown: string): number {
  const cjk = (markdown.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length;
  const nonCjkWords = markdown
    .replace(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  return cjk + nonCjkWords;
}

function stripFrontmatter(markdown: string): string {
  const normalized = markdown.replace(/\r\n|[\r\n\u2028\u2029]/g, "\n");
  return normalized.replace(/^---\n(?:[\s\S]*?\n)?---(?:\n|$)/, "").trim();
}

function extractFrontmatterUrl(fm: Record<string, unknown> | null): string {
  if (!fm) return "";
  if (typeof fm.url === "string" && fm.url.trim()) return fm.url.trim();
  if (typeof fm.source === "string" && fm.source.trim()) return fm.source.trim();
  return "";
}

export class InboxService {
  private readonly store: VaultStore;
  readonly timeZone: string;
  private readonly clipperOptions: ClipperOptions;
  private readonly now: () => Date;
  private readonly clipImpl: (url: string, options: ClipperOptions) => Promise<ClippedArticle>;

  constructor(deps: InboxServiceDeps) {
    this.store = deps.store;
    this.timeZone = deps.timeZone;
    this.clipperOptions = deps.clipperOptions;
    this.now = deps.now ?? (() => new Date());
    this.clipImpl = deps.clipImpl ?? clipUrl;
  }

  async extractUrl(rawInput: ExtractUrlInput): Promise<ClippedArticle> {
    const input = parseOrThrow(extractUrlInputSchema, rawInput);
    const normalizedUrl = normalizeHttpUrl(input.url);
    const article = await this.clipImpl(normalizedUrl, this.clipperOptions);
    return {
      ...article,
      url: stripTrackingParams(article.url),
    };
  }

  async addFleeting(rawInput: FleetingInput): Promise<FleetingResult> {
    const input = parseOrThrow(fleetingInputSchema, rawInput);
    const formatted = formatFleetingNote({
      content: input.content,
      title: input.title,
      description: input.description,
      tags: input.tags,
      now: this.now(),
      timeZone: this.timeZone,
    });

    const written = await this.store.createUniqueFile(
      formatted.path,
      formatted.markdown,
      `inbox(fleeting): ${formatted.title}`,
    );

    return {
      action: "created",
      path: written.path,
      title: formatted.title,
      commitSha: written.commitSha,
      htmlUrl: written.htmlUrl,
    };
  }

  async getDaily(rawInput: GetDailyInput = {}): Promise<GetDailyResult> {
    const input = parseOrThrow(getDailyInputSchema, rawInput);
    const target = getDailyNotePath(input.date, this.now(), this.timeZone);
    const existing = await this.store.getFile(target.path);
    return {
      exists: Boolean(existing),
      date: target.isoDate,
      path: target.path,
      content: existing?.content ?? null,
      htmlUrl: existing?.htmlUrl,
    };
  }

  async appendDaily(rawInput: DailyInput): Promise<DailyResult> {
    const input = parseOrThrow(dailyInputSchema, rawInput);
    const maxAttempts = 3;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const now = this.now();
      const target = getDailyNotePath(input.date, now, this.timeZone);
      const existing = await this.store.getFile(target.path);

      try {
        if (!existing) {
          const created = createDailyNote({
            content: input.content,
            date: input.date,
            now,
            timeZone: this.timeZone,
          });
          const written = await this.store.createFile(
            created.path,
            created.markdown,
            `inbox(daily): create ${created.isoDate}`,
          );
          return {
            action: "created",
            path: written.path,
            date: created.isoDate,
            commitSha: written.commitSha,
            htmlUrl: written.htmlUrl,
          };
        }

        const updatedMarkdown = appendToDailyNote(existing.content, {
          content: input.content,
          now,
          timeZone: this.timeZone,
        });
        const written = await this.store.updateFile(
          target.path,
          updatedMarkdown,
          existing.sha,
          `inbox(daily): append ${target.isoDate}`,
        );
        return {
          action: "appended",
          path: written.path,
          date: target.isoDate,
          commitSha: written.commitSha,
          htmlUrl: written.htmlUrl,
        };
      } catch (err) {
        const retryable =
          err instanceof AppError &&
          (err.code === "CONFLICT" || err.code === "FILE_ALREADY_EXISTS");
        if (retryable && attempt < maxAttempts) {
          continue;
        }
        throw err;
      }
    }

    throw new AppError(409, "CONFLICT", "Failed to append daily note after concurrent retries");
  }

  async addClipping(rawInput: ClippingInput): Promise<ClippingResult> {
    const input = parseOrThrow(clippingInputSchema, rawInput);
    const normalizedInputUrl = normalizeHttpUrl(input.url);

    const existingBeforeFetch = await this.findExistingClippingByUrl(normalizedInputUrl);
    if (existingBeforeFetch) {
      return {
        action: "existing",
        path: existingBeforeFetch.path,
        title: existingBeforeFetch.title,
        url: normalizedInputUrl,
        wordCount: existingBeforeFetch.wordCount,
        htmlUrl: existingBeforeFetch.htmlUrl,
      };
    }

    let finalUrl: string;
    let title: string;
    let author: string | string[] | undefined;
    let published: string | undefined;
    let description: string | undefined;
    let markdown: string;
    let wordCount: number;

    if (input.markdown !== undefined) {
      finalUrl = normalizedInputUrl;
      const fallbackHost = new URL(normalizedInputUrl).hostname;
      title = input.title || extractFirstHeadingTitle(input.markdown) || fallbackHost;
      author = input.author;
      published = input.published;
      description = input.description;
      markdown = input.markdown;
      wordCount = estimateWordCount(input.markdown);
    } else {
      const article = await this.clipImpl(normalizedInputUrl, this.clipperOptions);
      finalUrl = stripTrackingParams(article.url);
      if (normalizeUrlForDedup(finalUrl) !== normalizeUrlForDedup(normalizedInputUrl)) {
        const existingAfterFetch = await this.findExistingClippingByUrl(finalUrl);
        if (existingAfterFetch) {
          return {
            action: "existing",
            path: existingAfterFetch.path,
            title: existingAfterFetch.title,
            url: finalUrl,
            wordCount: existingAfterFetch.wordCount,
            htmlUrl: existingAfterFetch.htmlUrl,
          };
        }
      }
      title = input.title || article.title;
      author = input.author ?? article.author;
      published = input.published ?? article.published;
      description = input.description ?? article.description;
      markdown = article.markdown;
      wordCount = article.wordCount;
    }

    const formatted = formatClippingNote({
      url: finalUrl,
      title,
      author,
      published,
      description,
      tags: input.tags,
      markdown,
      now: this.now(),
      timeZone: this.timeZone,
    });

    return this.saveClippingDeduplicated({
      basePath: formatted.path,
      markdown: formatted.markdown,
      title: formatted.title,
      url: finalUrl,
      wordCount,
    });
  }

  private async findExistingClippingByUrl(
    url: string,
  ): Promise<{ path: string; title: string; wordCount: number; htmlUrl?: string } | null> {
    const targetDedupKey = normalizeUrlForDedup(url);
    const searchTerms = buildDedupSearchTerms(url);
    if (!targetDedupKey || searchTerms.length === 0) {
      return null;
    }

    const seenPaths = new Set<string>();
    for (const scope of DEDUP_SEARCH_SCOPES) {
      let hits: VaultSearchHit[];
      try {
        hits = await this.store.searchDedupFiles(searchTerms, scope);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[obsidian-inbox] Cross-day dedup search failed for scope "${scope}": ${msg}`);
        continue;
      }

      for (const hit of hits) {
        if (seenPaths.has(hit.path)) continue;
        seenPaths.add(hit.path);

        let existing: VaultFile | null;
        try {
          existing = await this.store.getDedupFile(hit.path);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`[obsidian-inbox] Failed to verify dedup candidate ${hit.path}: ${msg}`);
          continue;
        }
        if (!existing) continue;

        const fm = parseNoteFrontmatter(existing.content);
        const existingUrl = extractFrontmatterUrl(fm);
        if (existingUrl && normalizeUrlForDedup(existingUrl) === targetDedupKey) {
          const fallbackTitle = existing.path.slice(existing.path.lastIndexOf("/") + 1).replace(/\.md$/i, "");
          const title = typeof fm?.title === "string" && fm.title.trim() ? fm.title.trim() : fallbackTitle;
          return {
            path: existing.path,
            title,
            wordCount: estimateWordCount(stripFrontmatter(existing.content)),
            htmlUrl: existing.htmlUrl ?? hit.htmlUrl,
          };
        }
      }
    }

    return null;
  }

  private async saveClippingDeduplicated(params: {
    basePath: string;
    markdown: string;
    title: string;
    url: string;
    wordCount: number;
  }): Promise<ClippingResult> {
    const maxAttempts = 20;
    const targetDedupKey = normalizeUrlForDedup(params.url);
    const commitMessage = `inbox(clipping): ${params.title}`;
    let attempt = 1;
    let conflictRetries = 0;

    while (attempt <= maxAttempts) {
      const candidatePath = withNumericSuffix(params.basePath, attempt);
      try {
        const written = await this.store.createFile(candidatePath, params.markdown, commitMessage);
        return {
          action: "created",
          path: written.path,
          title: params.title,
          url: params.url,
          wordCount: params.wordCount,
          commitSha: written.commitSha,
          htmlUrl: written.htmlUrl,
        };
      } catch (err) {
        if (err instanceof AppError && err.code === "CONFLICT" && conflictRetries < 2) {
          conflictRetries++;
          continue;
        }
        if (err instanceof AppError && err.code === "FILE_ALREADY_EXISTS") {
          const existing = await this.store.getFile(candidatePath);
          if (existing && targetDedupKey) {
            const fm = parseNoteFrontmatter(existing.content);
            const existingUrl = extractFrontmatterUrl(fm);
            if (existingUrl && normalizeUrlForDedup(existingUrl) === targetDedupKey) {
              return {
                action: "existing",
                path: existing.path,
                title: typeof fm?.title === "string" && fm.title ? fm.title : params.title,
                url: params.url,
                wordCount: params.wordCount,
                htmlUrl: existing.htmlUrl,
              };
            }
          }
          if (attempt < maxAttempts) {
            attempt++;
            conflictRetries = 0;
            continue;
          }
        }
        throw err;
      }
    }

    throw new AppError(409, "FILE_ALREADY_EXISTS", `Could not find unique filename for ${params.basePath}`);
  }

  async listRecentInbox(rawInput: ListRecentInput = {}): Promise<ListRecentResult> {
    const input = parseOrThrow(listRecentInputSchema, rawInput);

    if (input.readPath) {
      const existing = await this.store.getFile(input.readPath);
      return {
        items: [],
        file: existing
          ? {
              path: existing.path,
              frontmatter: parseNoteFrontmatter(existing.content),
              content: existing.content,
              htmlUrl: existing.htmlUrl,
            }
          : null,
      };
    }

    const { type, limit } = input;
    const tasks: Array<Promise<RecentInboxItem[]>> = [];
    if (type === "all" || type === "fleeting") {
      tasks.push(this.listRecentFleeting(limit));
    }
    if (type === "all" || type === "clippings") {
      tasks.push(this.listRecentClippings(limit));
    }
    if (type === "all" || type === "daily") {
      tasks.push(this.listRecentDaily(limit));
    }

    const groups = await Promise.all(tasks);
    const merged = groups.flat();
    return {
      items: type === "all" ? merged.slice(0, limit * 3) : merged.slice(0, limit),
    };
  }

  private async listRecentFleeting(limit: number): Promise<RecentInboxItem[]> {
    const entries = await this.store.listDir("01-每日/zk");
    return entries
      .filter((e) => e.type === "file" && /^\d{4}-\d{2}-\d{2} \d{4}(?:-\d+)?\.md$/.test(e.name))
      .sort((a, b) => b.name.localeCompare(a.name))
      .slice(0, limit)
      .map((e) => ({ kind: "fleeting", path: e.path, name: e.name, htmlUrl: e.htmlUrl }));
  }

  private async listRecentClippings(limit: number): Promise<RecentInboxItem[]> {
    const dateDirs = (await this.store.listDir("Clippings"))
      .filter((e) => e.type === "dir" && /^\d{4}-\d{2}-\d{2}$/.test(e.name))
      .sort((a, b) => b.name.localeCompare(a.name))
      .slice(0, 3);

    const collected: RecentInboxItem[] = [];
    for (const dir of dateDirs) {
      if (collected.length >= limit) break;
      const files = (await this.store.listDir(dir.path))
        .filter((e) => e.type === "file" && e.name.endsWith(".md") && !e.name.startsWith("."))
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const f of files) {
        collected.push({ kind: "clipping", path: f.path, name: f.name, htmlUrl: f.htmlUrl });
        if (collected.length >= limit) break;
      }
    }
    return collected;
  }

  private async listRecentDaily(limit: number): Promise<RecentInboxItem[]> {
    const years = (await this.store.listDir("01-每日"))
      .filter((e) => e.type === "dir" && /^\d{4}$/.test(e.name))
      .sort((a, b) => b.name.localeCompare(a.name))
      .slice(0, 2);

    const collected: RecentInboxItem[] = [];
    for (const yearDir of years) {
      if (collected.length >= limit) break;
      const months = (await this.store.listDir(yearDir.path))
        .filter((e) => e.type === "dir" && /^\d{2}$/.test(e.name))
        .sort((a, b) => b.name.localeCompare(a.name))
        .slice(0, 2);
      for (const monthDir of months) {
        if (collected.length >= limit) break;
        const files = (await this.store.listDir(monthDir.path))
          .filter((e) => e.type === "file" && /^\d{4}-\d{2}-\d{2}\.md$/.test(e.name))
          .sort((a, b) => b.name.localeCompare(a.name));
        for (const f of files) {
          collected.push({ kind: "daily", path: f.path, name: f.name, htmlUrl: f.htmlUrl });
          if (collected.length >= limit) break;
        }
      }
    }
    return collected;
  }
}

function parseOrThrow<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => (issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message))
      .join("; ");
    throw new AppError(400, "VALIDATION_ERROR", issues);
  }
  return result.data;
}
