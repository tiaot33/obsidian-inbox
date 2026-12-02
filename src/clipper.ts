import type { LookupAddress, LookupOptions } from "node:dns";
import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { Defuddle } from "defuddle/node";
import { parse as parseYaml } from "yaml";
import { AppError } from "./errors.js";

export interface ClippedArticle {
  url: string;
  title: string;
  author?: string;
  published?: string;
  description?: string;
  markdown: string;
  wordCount: number;
}

export interface ClipperOptions {
  timeoutMs: number;
  minContentLength: number;
  maxBytes?: number;
  webDefuddleBaseUrl?: string;
  fetchImpl?: typeof globalThis.fetch;
  lookupImpl?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

const MAX_REDIRECTS = 5;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024; // 5 MB
const DEFAULT_WEB_DEFUDDLE_BASE_URL = "https://defuddle.md";
const MAX_WEB_DEFUDDLE_TIMEOUT_MS = 8_000;

const GLOBAL_TRACKING_PARAMS = new Set([
  "_ga",
  "_gl",
  "_hsenc",
  "_hsmi",
  "dclid",
  "fbclid",
  "gclid",
  "igshid",
  "mc_cid",
  "mc_eid",
  "mkt_tok",
  "msclkid",
  "si",
  "spm",
  "ttclid",
  "twclid",
  "wickedid",
  "yclid",
]);

const TWITTER_TRACKING_PARAMS = new Set(["s", "t"]);
const BILIBILI_TRACKING_PARAMS = new Set([
  "spm_id_from",
  "vd_source",
  "share_source",
  "share_medium",
  "share_plat",
  "share_session_id",
  "share_tag",
  "unique_k",
]);
const WECHAT_TRACKING_PARAMS = new Set([
  "chksm",
  "mpshare",
  "scene",
  "srcid",
  "sharer_shareinfo",
  "sharer_shareinfo_first",
]);

function countChar(str: string, ch: string): number {
  let n = 0;
  for (let i = 0; i < str.length; i++) {
    if (str[i] === ch) n++;
  }
  return n;
}

export function extractHttpUrl(rawInput: string): string {
  const trimmed = rawInput.trim();
  if (!trimmed) return "";

  if (/^https?:\/\/\S+$/i.test(trimmed)) {
    return trimmed.replace(/[。，、！？；：“”‘’（）【】《》]+$/u, "");
  }

  const match = /https?:\/\/[^\s<>"'`\u3000]+/i.exec(trimmed);
  if (!match) {
    return trimmed;
  }

  let url = match[0].replace(/[。，、！？；：“”‘’（）【】《》]+$/u, "").replace(/[.,;:!?]+$/, "");
  while (url.endsWith(")") && countChar(url, ")") > countChar(url, "(")) {
    url = url.slice(0, -1);
  }
  while (url.endsWith("]") && countChar(url, "]") > countChar(url, "[")) {
    url = url.slice(0, -1);
  }
  return url.replace(/[.,;:!?]+$/, "");
}

function isDomainOrSubdomain(host: string, root: string): boolean {
  return host === root || host.endsWith(`.${root}`);
}

export function stripTrackingParams(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return rawUrl;
  }
  if (!parsed.search) {
    return parsed.toString();
  }

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  const isTwitter = isDomainOrSubdomain(host, "x.com") || isDomainOrSubdomain(host, "twitter.com");
  const isBilibili = isDomainOrSubdomain(host, "bilibili.com");
  const isWechat = host === "mp.weixin.qq.com";

  const keysToDelete: string[] = [];
  for (const key of parsed.searchParams.keys()) {
    const lower = key.toLowerCase();
    if (
      lower.startsWith("utm_") ||
      GLOBAL_TRACKING_PARAMS.has(lower) ||
      (isTwitter && TWITTER_TRACKING_PARAMS.has(lower)) ||
      (isBilibili && BILIBILI_TRACKING_PARAMS.has(lower)) ||
      (isWechat && WECHAT_TRACKING_PARAMS.has(lower))
    ) {
      keysToDelete.push(key);
    }
  }

  for (const key of keysToDelete) {
    parsed.searchParams.delete(key);
  }

  return parsed.toString();
}

export function normalizeHttpUrl(rawInput: string): string {
  const candidate = extractHttpUrl(rawInput);
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new AppError(400, "INVALID_URL", `Invalid URL: ${rawInput}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new AppError(400, "INVALID_URL", `Only http/https URLs are supported: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new AppError(400, "INVALID_URL", "URLs with embedded credentials are not allowed");
  }
  if (!parsed.hostname) {
    throw new AppError(400, "INVALID_URL", `Invalid URL hostname: ${rawInput}`);
  }
  return stripTrackingParams(parsed.toString());
}

export function normalizeUrlForDedup(rawUrl: string): string {
  try {
    const cleaned = stripTrackingParams(rawUrl.trim());
    const parsed = new URL(cleaned);
    parsed.hash = "";
    parsed.searchParams.sort();
    if (parsed.pathname.length > 1) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, "");
    }
    return parsed.toString();
  } catch {
    return "";
  }
}

export function buildDedupSearchTerms(rawUrl: string): string[] {
  try {
    const cleaned = stripTrackingParams(rawUrl.trim());
    const parsed = new URL(cleaned);
    parsed.hash = "";
    if (parsed.pathname.length > 1) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, "");
    }
    const base = `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`;
    const terms: string[] = [base];
    const params = Array.from(parsed.searchParams.entries()).sort(([ak, av], [bk, bv]) =>
      ak === bk ? av.localeCompare(bv) : ak.localeCompare(bk),
    );
    for (const [key, value] of params) {
      const token = value ? `${key}=${value}` : key;
      if (token && !terms.includes(token)) {
        terms.push(token);
      }
    }
    return terms;
  } catch {
    return [];
  }
}

const PRIVATE_IP_BLOCKLIST = (() => {
  const list = new BlockList();
  // IPv4 special-purpose ranges (IANA RFC 6890); BlockList also matches ::ffff:0:0/96 mapped forms
  list.addSubnet("0.0.0.0", 8, "ipv4");
  list.addSubnet("10.0.0.0", 8, "ipv4");
  list.addSubnet("100.64.0.0", 10, "ipv4");
  list.addSubnet("127.0.0.0", 8, "ipv4");
  list.addSubnet("169.254.0.0", 16, "ipv4");
  list.addSubnet("172.16.0.0", 12, "ipv4");
  list.addSubnet("192.0.0.0", 24, "ipv4");
  list.addSubnet("192.0.2.0", 24, "ipv4");
  list.addSubnet("192.168.0.0", 16, "ipv4");
  list.addSubnet("198.18.0.0", 15, "ipv4");
  list.addSubnet("198.51.100.0", 24, "ipv4");
  list.addSubnet("203.0.113.0", 24, "ipv4");
  list.addSubnet("224.0.0.0", 4, "ipv4");
  list.addSubnet("240.0.0.0", 4, "ipv4");

  // IPv6 special-purpose & transition ranges
  list.addAddress("::", "ipv6");
  list.addAddress("::1", "ipv6");
  list.addSubnet("::", 96, "ipv6"); // IPv4-compatible
  list.addSubnet("::ffff:0:0:0", 96, "ipv6"); // IPv4-translated
  list.addSubnet("64:ff9b::", 96, "ipv6"); // NAT64 well-known
  list.addSubnet("64:ff9b:1::", 48, "ipv6"); // NAT64 local-use
  list.addSubnet("100::", 64, "ipv6"); // Discard-only
  list.addSubnet("2001::", 32, "ipv6"); // Teredo
  list.addSubnet("2001:2::", 48, "ipv6"); // Benchmarking
  list.addSubnet("2001:db8::", 32, "ipv6"); // Documentation
  list.addSubnet("2002::", 16, "ipv6"); // 6to4
  list.addSubnet("fc00::", 7, "ipv6"); // Unique-local
  list.addSubnet("fe80::", 10, "ipv6"); // Link-local
  list.addSubnet("ff00::", 8, "ipv6"); // Multicast
  return list;
})();

export function isPrivateIp(ip: string): boolean {
  const trimmed = ip.trim();
  const version = isIP(trimmed);
  if (version === 4) {
    return PRIVATE_IP_BLOCKLIST.check(trimmed, "ipv4");
  }
  if (version === 6) {
    return PRIVATE_IP_BLOCKLIST.check(trimmed, "ipv6");
  }
  return true;
}

function validateUrlStructure(rawUrl: string): { parsed: URL; hostname: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new AppError(400, "INVALID_URL", `Invalid URL: ${rawUrl}`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new AppError(400, "INVALID_URL", `Only http/https URLs are supported: ${parsed.protocol}`);
  }

  if (parsed.username || parsed.password) {
    throw new AppError(400, "INVALID_URL", "URLs with embedded credentials are not allowed");
  }

  const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const hostname = isIP(rawHost) !== 0 ? rawHost : rawHost.replace(/\.+$/, "");

  if (
    !hostname ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    throw new AppError(400, "DISALLOWED_URL", `Disallowed hostname: ${rawHost}`);
  }

  if (isIP(hostname) !== 0 && isPrivateIp(hostname)) {
    throw new AppError(400, "DISALLOWED_URL", `Private or reserved IP is not allowed: ${hostname}`);
  }

  return { parsed, hostname };
}

async function resolveAndValidatePublicIps(
  hostname: string,
  lookupImpl?: (hostname: string) => Promise<Array<{ address: string; family: number }>>,
): Promise<Array<{ address: string; family: number }>> {
  const resolve = lookupImpl ?? ((host: string) => lookup(host, { all: true }));
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await resolve(hostname);
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(400, "DNS_LOOKUP_FAILED", `Failed to resolve hostname: ${hostname}`);
  }

  if (addresses.length === 0) {
    throw new AppError(400, "DNS_LOOKUP_FAILED", `No IP addresses resolved for hostname: ${hostname}`);
  }

  for (const record of addresses) {
    if (isPrivateIp(record.address)) {
      throw new AppError(400, "DISALLOWED_URL", `Hostname resolves to private IP: ${hostname}`);
    }
  }

  return addresses;
}

export async function assertPublicHttpUrl(
  rawUrl: string,
  lookupImpl?: (hostname: string) => Promise<Array<{ address: string; family: number }>>,
): Promise<URL> {
  const { parsed, hostname } = validateUrlStructure(rawUrl);
  if (isIP(hostname) === 0) {
    await resolveAndValidatePublicIps(hostname, lookupImpl);
  }
  return parsed;
}

async function cancelBodyQuietly(res: Response | null): Promise<void> {
  if (!res?.body) return;
  try {
    await res.body.cancel();
  } catch {
    // Ignore stream cancellation cleanup errors
  }
}

function pinnedRequest(
  targetUrl: URL,
  options: {
    signal: AbortSignal;
    headers: Record<string, string>;
    lookupImpl?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  },
): Promise<Response> {
  const mod = targetUrl.protocol === "https:" ? https : http;

  return new Promise<Response>((resolve, reject) => {
    const req = mod.request(
      targetUrl,
      {
        method: "GET",
        headers: options.headers,
        signal: options.signal,
        agent: false,
        lookup(
          hostname: string,
          opts: LookupOptions,
          cb: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
        ) {
          const cleanHost = isIP(hostname) !== 0 ? hostname : hostname.toLowerCase().replace(/\.+$/, "");
          if (isIP(cleanHost) !== 0) {
            if (isPrivateIp(cleanHost)) {
              cb(new AppError(400, "DISALLOWED_URL", `Private or reserved IP is not allowed: ${cleanHost}`), "");
              return;
            }
            const family = isIP(cleanHost);
            if (opts?.all) {
              cb(null, [{ address: cleanHost, family }]);
            } else {
              cb(null, cleanHost, family);
            }
            return;
          }

          resolveAndValidatePublicIps(cleanHost, options.lookupImpl).then(
            (records) => {
              if (opts?.all) {
                cb(null, records);
              } else {
                cb(null, records[0].address, records[0].family);
              }
            },
            (err: unknown) => cb(err instanceof Error ? err : new Error(String(err)), ""),
          );
        },
      },
      (res) => {
        const status = res.statusCode ?? 502;
        const headers = new Headers();
        for (const [key, val] of Object.entries(res.headers)) {
          if (Array.isArray(val)) {
            for (const item of val) headers.append(key, item);
          } else if (typeof val === "string") {
            headers.set(key, val);
          }
        }

        // Null-body statuses (and redirects where body is unused)
        if ((status >= 300 && status < 400) || status === 204 || status === 205 || status === 304) {
          res.resume();
          resolve(new Response(null, { status, headers }));
          return;
        }

        const encoding = (res.headers["content-encoding"] ?? "").toLowerCase().trim();
        let stream: Readable = res;
        if (encoding === "gzip" || encoding === "x-gzip") {
          const gunzip = createGunzip();
          res.on("error", (err) => gunzip.destroy(err));
          stream = res.pipe(gunzip);
          headers.delete("content-length");
        } else if (encoding === "deflate") {
          const inflate = createInflate();
          res.on("error", (err) => inflate.destroy(err));
          stream = res.pipe(inflate);
          headers.delete("content-length");
        } else if (encoding === "br") {
          const brotli = createBrotliDecompress();
          res.on("error", (err) => brotli.destroy(err));
          stream = res.pipe(brotli);
          headers.delete("content-length");
        }

        const webBody = Readable.toWeb(stream) as ReadableStream<Uint8Array>;
        resolve(new Response(webBody, { status, headers }));
      },
    );

    req.on("error", (err) => reject(err));
    req.end();
  });
}

async function readTextWithLimit(res: Response, maxBytes: number, signal: AbortSignal): Promise<string> {
  const contentLength = res.headers.get("content-length");
  if (contentLength && Number(contentLength) > maxBytes) {
    await cancelBodyQuietly(res);
    throw new AppError(422, "CONTENT_TOO_LARGE", `Page exceeds max size of ${maxBytes} bytes`);
  }

  if (!res.body) {
    return "";
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      if (signal.aborted) {
        throw signal.reason ?? new Error("Operation timed out");
      }
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new AppError(422, "CONTENT_TOO_LARGE", `Page exceeds max size of ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    if (err instanceof AppError) {
      throw err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new AppError(502, "FETCH_FAILED", `Failed while reading response body: ${msg}`);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }

  return Buffer.concat(chunks).toString("utf8");
}

function prepareDefuddleFrontmatter(fm: string): string {
  // defuddle.md escapes \" and \n in double-quoted scalars without escaping lone backslashes (e.g. C:\tools)
  return fm.replace(/^([A-Za-z0-9_-]+:\s*")(.*)("\s*)$/gm, (_line, prefix: string, inner: string, suffix: string) => {
    const safeInner = inner.replace(/\\(?![\\"nr/]|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2})/g, "\\\\");
    return `${prefix}${safeInner}${suffix}`;
  });
}

function yamlValueToString(val: unknown): string | undefined {
  if (val === null || val === undefined) return undefined;
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed || undefined;
  }
  if (val instanceof Date) {
    return val.toISOString();
  }
  if (Array.isArray(val)) {
    const joined = val
      .map((item) => yamlValueToString(item))
      .filter((item): item is string => Boolean(item))
      .join(", ");
    return joined || undefined;
  }
  if (typeof val === "number" || typeof val === "boolean") {
    return String(val);
  }
  return undefined;
}

export function parseDefuddleMarkdown(raw: string, fallbackUrl: URL): ClippedArticle | null {
  const normalized = raw.replace(/\r\n/g, "\n");
  const fmMatch = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (!fmMatch) {
    return null;
  }

  let parsedMeta: unknown;
  try {
    parsedMeta = parseYaml(prepareDefuddleFrontmatter(fmMatch[1]), { maxAliasCount: 10 });
  } catch {
    return null;
  }

  if (!parsedMeta || typeof parsedMeta !== "object" || Array.isArray(parsedMeta)) {
    return null;
  }

  const meta = parsedMeta as Record<string, unknown>;
  const sourceRaw = yamlValueToString(meta.source);
  let finalUrl = stripTrackingParams(fallbackUrl.toString());
  if (sourceRaw) {
    try {
      const parsedSource = new URL(sourceRaw);
      if (parsedSource.protocol === "http:" || parsedSource.protocol === "https:") {
        finalUrl = stripTrackingParams(parsedSource.toString());
      }
    } catch {
      // Keep fallbackUrl
    }
  }

  const wordCountRaw = meta.word_count;
  const parsedWordCount =
    typeof wordCountRaw === "number"
      ? Math.trunc(wordCountRaw)
      : typeof wordCountRaw === "string"
        ? Number.parseInt(wordCountRaw, 10)
        : 0;

  return {
    url: finalUrl,
    title: yamlValueToString(meta.title) || fallbackUrl.hostname,
    author: yamlValueToString(meta.author),
    published: yamlValueToString(meta.published),
    description: yamlValueToString(meta.description),
    markdown: normalized.slice(fmMatch[0].length).trim(),
    wordCount: Number.isFinite(parsedWordCount) && parsedWordCount > 0 ? parsedWordCount : 0,
  };
}

async function tryWebDefuddle(targetUrl: URL, options: ClipperOptions, maxBytes: number): Promise<ClippedArticle> {
  const baseUrl = (options.webDefuddleBaseUrl ?? DEFAULT_WEB_DEFUDDLE_BASE_URL).replace(/\/+$/, "");
  if (!baseUrl) {
    throw new Error("Web Defuddle disabled");
  }

  const cleanTarget = new URL(targetUrl.toString());
  cleanTarget.hash = "";
  const requestUrl = `${baseUrl}/${cleanTarget.toString()}`;
  const signal = AbortSignal.timeout(options.timeoutMs);
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  const res = await fetchFn(requestUrl, {
    method: "GET",
    redirect: "manual",
    signal,
    headers: {
      Accept: "text/markdown, text/plain;q=0.9",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      "User-Agent": "obsidian-inbox/1.0",
    },
  });

  if (!res.ok) {
    await cancelBodyQuietly(res);
    throw new Error(`HTTP ${res.status}`);
  }

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("text/markdown") && !contentType.includes("text/plain")) {
    await cancelBodyQuietly(res);
    throw new Error(`unexpected content-type: ${contentType || "missing"}`);
  }

  const rawMarkdown = await readTextWithLimit(res, maxBytes, signal);
  const article = parseDefuddleMarkdown(rawMarkdown, cleanTarget);
  if (!article) {
    throw new Error("missing Defuddle YAML frontmatter");
  }

  if (article.markdown.length < options.minContentLength) {
    throw new Error(`extracted content too short (${article.markdown.length} < ${options.minContentLength})`);
  }

  return article;
}

async function clipWithNpmDefuddle(initialUrl: URL, options: ClipperOptions, maxBytes: number): Promise<ClippedArticle> {
  const signal = AbortSignal.timeout(options.timeoutMs);
  const requestHeaders: Record<string, string> = {
    "User-Agent":
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "Accept-Encoding": "gzip, deflate, br",
  };

  let currentUrl = options.fetchImpl ? await assertPublicHttpUrl(initialUrl.toString(), options.lookupImpl) : initialUrl;
  let response: Response | null = null;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    try {
      if (options.fetchImpl) {
        response = await options.fetchImpl(currentUrl.toString(), {
          method: "GET",
          redirect: "manual",
          signal,
          headers: requestHeaders,
        });
      } else {
        response = await pinnedRequest(currentUrl, {
          signal,
          headers: requestHeaders,
          lookupImpl: options.lookupImpl,
        });
      }
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new AppError(502, "FETCH_FAILED", `Failed to fetch URL: ${msg}`);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await cancelBodyQuietly(response);
      if (!location) {
        throw new AppError(502, "FETCH_FAILED", `Redirect (${response.status}) without Location header`);
      }
      if (hop === MAX_REDIRECTS) {
        throw new AppError(502, "TOO_MANY_REDIRECTS", `Too many redirects (> ${MAX_REDIRECTS})`);
      }
      let resolvedNext: string;
      try {
        resolvedNext = new URL(location, currentUrl).toString();
      } catch {
        throw new AppError(400, "INVALID_URL", `Invalid redirect Location: ${location}`);
      }
      if (options.fetchImpl) {
        currentUrl = await assertPublicHttpUrl(resolvedNext, options.lookupImpl);
      } else {
        currentUrl = validateUrlStructure(resolvedNext).parsed;
      }
      continue;
    }

    break;
  }

  if (!response) {
    throw new AppError(502, "FETCH_FAILED", "No response received");
  }

  if (!response.ok) {
    await cancelBodyQuietly(response);
    throw new AppError(
      422,
      "UPSTREAM_HTTP_ERROR",
      `Target URL returned HTTP ${response.status}; refused to save error page`,
    );
  }

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (
    contentType &&
    !contentType.includes("text/html") &&
    !contentType.includes("application/xhtml+xml") &&
    !contentType.includes("text/plain")
  ) {
    await cancelBodyQuietly(response);
    throw new AppError(422, "UNSUPPORTED_CONTENT_TYPE", `Unsupported content-type: ${contentType}`);
  }

  const html = await readTextWithLimit(response, maxBytes, signal);
  const finalUrl = stripTrackingParams(currentUrl.toString());

  let result: Awaited<ReturnType<typeof Defuddle>>;
  try {
    result = await Defuddle(html, finalUrl, {
      markdown: true,
      useAsync: false,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new AppError(422, "EXTRACTION_FAILED", `Failed to parse page content: ${msg}`);
  }

  const markdown = (result.content ?? "").trim();
  if (markdown.length < options.minContentLength) {
    throw new AppError(
      422,
      "EXTRACTION_TOO_SHORT",
      `Extracted content too short (${markdown.length} chars < ${options.minContentLength}); page may require login or anti-bot verification`,
    );
  }

  const title = result.title?.trim() || currentUrl.hostname;

  return {
    url: finalUrl,
    title,
    author: result.author?.trim() || undefined,
    published: result.published?.trim() || undefined,
    description: result.description?.trim() || undefined,
    markdown,
    wordCount: result.wordCount ?? 0,
  };
}

export async function clipUrl(rawUrl: string, options: ClipperOptions): Promise<ClippedArticle> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const startedAt = Date.now();
  const cleanedRaw = stripTrackingParams(extractHttpUrl(rawUrl));
  // Always validate scheme, credentials, disallowed hostnames, and private IP literals before any outbound call
  const { parsed: initialUrl } = validateUrlStructure(cleanedRaw);

  const webTimeoutMs = Math.min(
    MAX_WEB_DEFUDDLE_TIMEOUT_MS,
    Math.max(250, Math.floor(options.timeoutMs * 0.6)),
    options.timeoutMs,
  );

  try {
    return await tryWebDefuddle(initialUrl, { ...options, timeoutMs: webTimeoutMs }, maxBytes);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`[obsidian-inbox] Web Defuddle failed (${reason}), falling back to local npm defuddle`);
  }

  const elapsedMs = Date.now() - startedAt;
  const remainingMs = Math.min(options.timeoutMs, Math.max(250, options.timeoutMs - elapsedMs));
  return clipWithNpmDefuddle(initialUrl, { ...options, timeoutMs: remainingMs }, maxBytes);
}
