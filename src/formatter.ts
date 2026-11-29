import { parse as parseYaml } from "yaml";
import { AppError } from "./errors.js";

const LINE_BREAK_GLOBAL_RE = /\r\n|[\r\n\u2028\u2029]/g;
const LINE_BREAK_RUN_RE = /[\r\n\u2028\u2029]+/g;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const FRONTMATTER_BLOCK_RE = /^---\r?\n(?:([\s\S]*?)\r?\n)?---(?=\r?\n|$)/;

export interface DateParts {
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
  isoDate: string; // YYYY-MM-DD
  isoDateTime: string; // YYYY-MM-DDTHH:mm
  fleetingStamp: string; // YYYY-MM-DD HHmm
}

export function getDateParts(date: Date, timeZone: string): DateParts {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });

  const parts = new Map<string, string>();
  for (const part of formatter.formatToParts(date)) {
    parts.set(part.type, part.value);
  }

  const year = parts.get("year") ?? "1970";
  const month = parts.get("month") ?? "01";
  const day = parts.get("day") ?? "01";
  const rawHour = parts.get("hour") ?? "00";
  const hour = rawHour === "24" ? "00" : rawHour;
  const minute = parts.get("minute") ?? "00";

  return {
    year,
    month,
    day,
    hour,
    minute,
    isoDate: `${year}-${month}-${day}`,
    isoDateTime: `${year}-${month}-${day}T${hour}:${minute}`,
    fleetingStamp: `${year}-${month}-${day} ${hour}${minute}`,
  };
}

export function parseDailyDate(dateStr: string): { year: string; month: string; day: string; isoDate: string } {
  const trimmed = dateStr.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) {
    throw new AppError(400, "INVALID_DATE", `date must be YYYY-MM-DD, got: ${dateStr}`);
  }
  const [, year, month, day] = match;
  const check = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (
    check.getUTCFullYear() !== Number(year) ||
    check.getUTCMonth() + 1 !== Number(month) ||
    check.getUTCDate() !== Number(day)
  ) {
    throw new AppError(400, "INVALID_DATE", `Invalid calendar date: ${dateStr}`);
  }
  return { year, month, day, isoDate: trimmed };
}

export function sanitizeFilename(raw: string, fallback = "Untitled"): string {
  const cleaned = raw
    .toWellFormed()
    .replace(/[\x00-\x1f\x7f\u200B-\u200F\u2028-\u202E\uFEFF]+/g, " ")
    .replace(/[/\\:*?"<>|#^\[\]]/g, " ")
    .replace(/\.{2,}/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^\.+|\.+$/g, "")
    .trim();

  if (!cleaned) return fallback;
  const capped = Array.from(cleaned)
    .slice(0, 100)
    .join("")
    .toWellFormed()
    .replace(/\.+$/, "")
    .trim();

  if (!capped) return fallback;
  if (WINDOWS_RESERVED_NAME_RE.test(capped)) {
    return `_${capped}`;
  }
  return capped;
}

export function yamlQuote(value: string): string {
  return JSON.stringify(value.toWellFormed().replace(LINE_BREAK_RUN_RE, " ").trim());
}

export function yamlScalar(value: string | undefined): string {
  if (!value) return "";
  const normalized = value.toWellFormed().replace(LINE_BREAK_RUN_RE, " ").trim();
  if (!normalized) return "";
  return JSON.stringify(normalized);
}

function tryValidIsoDate(candidate: string): string {
  try {
    return parseDailyDate(candidate).isoDate;
  } catch {
    return "";
  }
}

function normalizePublishedDate(raw: string | undefined, timeZone: string): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return tryValidIsoDate(trimmed);
  }

  const parsed = Date.parse(trimmed);
  if (!Number.isNaN(parsed)) {
    const candidate = getDateParts(new Date(parsed), timeZone).isoDate;
    const valid = tryValidIsoDate(candidate);
    if (valid) return valid;
  }

  const prefix = /^(\d{4}-\d{2}-\d{2})\b/.exec(trimmed);
  if (prefix) {
    return tryValidIsoDate(prefix[1]);
  }
  return "";
}

export function parseNoteFrontmatter(markdown: string): Record<string, unknown> | null {
  const normalized = markdown.replace(LINE_BREAK_GLOBAL_RE, "\n");
  const match = FRONTMATTER_BLOCK_RE.exec(normalized);
  if (!match) {
    return null;
  }
  const rawFm = match[1] ?? "";
  if (!rawFm.trim()) {
    return {};
  }
  try {
    const parsed = parseYaml(rawFm, { maxAliasCount: 10 });
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function parseAuthors(raw: string | string[] | undefined): string[] {
  if (!raw) return [];
  const pieces = Array.isArray(raw) ? raw.flatMap((item) => item.split(/[,，;；]/)) : raw.split(/[,，;；]/);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const piece of pieces) {
    const cleaned = piece
      .toWellFormed()
      .replace(/[\x00-\x1f\x7f\u2028\u2029\[\]"|#^\\/]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
  }
  return result;
}

function sanitizeTags(rawTags: string[] | undefined): string[] {
  if (!rawTags || rawTags.length === 0) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of rawTags) {
    const cleaned = raw
      .toWellFormed()
      .replace(/^#+/, "")
      .replace(/[\x00-\x1f\x7f\u2028\u2029\[\]"'`,，;；]+/g, " ")
      .trim()
      .replace(/\s+/g, "-")
      .slice(0, 60);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
    if (result.length >= 20) break;
  }
  return result;
}

function formatTagsLines(rawTags: string[] | undefined): string[] {
  const tags = sanitizeTags(rawTags);
  if (tags.length === 0) {
    return ["tags: []"];
  }
  return ["tags:", ...tags.map((tag) => `  - ${yamlQuote(tag)}`)];
}

export function formatFleetingNote(input: {
  content: string;
  title?: string;
  description?: string;
  tags?: string[];
  now: Date;
  timeZone: string;
}): { path: string; markdown: string; title: string } {
  const content = input.content.replace(LINE_BREAK_GLOBAL_RE, "\n").trim();
  if (!content) {
    throw new AppError(400, "EMPTY_CONTENT", "content cannot be empty");
  }

  const dp = getDateParts(input.now, input.timeZone);
  const cleanInputTitle = input.title?.replace(LINE_BREAK_RUN_RE, " ").trim();
  const title = cleanInputTitle || dp.fleetingStamp;
  const description = yamlScalar(input.description);
  const filePath = `01-每日/zk/${dp.fleetingStamp}.md`;

  const lines = [
    "---",
    ...formatTagsLines(input.tags),
    "aliases: []",
    `title: ${yamlQuote(title)}`,
    description ? `description: ${description}` : "description:",
    "categories:",
    '  - "[[闪念]]"',
    "parent:",
    "topics:",
    `created_at: ${dp.isoDateTime}`,
    `modified_at: ${dp.isoDateTime}`,
    "---",
    "",
    content,
    "",
  ];

  return {
    path: filePath,
    markdown: lines.join("\n"),
    title,
  };
}

function formatWorkLogLines(content: string): string[] {
  const rawLines = content.replace(LINE_BREAK_GLOBAL_RE, "\n").split("\n");
  const result: string[] = [];

  for (const rawLine of rawLines) {
    const match = /^([ \t]*)(.*)$/.exec(rawLine);
    const rawIndent = match?.[1] ?? "";
    const trimmed = (match?.[2] ?? "").trim();
    if (!trimmed || /^[-*]\s*$/.test(trimmed)) {
      continue;
    }

    const indentSpaces = rawIndent.replace(/\t/g, "  ").length;
    const prefix = result.length > 0 && indentSpaces >= 2 ? "  ".repeat(Math.min(4, Math.floor(indentSpaces / 2))) : "";
    const bullet = trimmed.startsWith("- ") ? trimmed : `- ${trimmed}`;
    result.push(`${prefix}${bullet}`);
  }

  if (result.length === 0) {
    throw new AppError(400, "EMPTY_CONTENT", "content cannot be empty");
  }

  return result;
}

export function getDailyNotePath(dateStr: string | undefined, now: Date, timeZone: string): {
  path: string;
  title: string;
  isoDate: string;
} {
  const target = dateStr ? parseDailyDate(dateStr) : getDateParts(now, timeZone);
  return {
    path: `01-每日/${target.year}/${target.month}/${target.isoDate}.md`,
    title: `${target.year}/${target.month}/${target.isoDate}`,
    isoDate: target.isoDate,
  };
}

export function createDailyNote(input: {
  content: string;
  date?: string;
  now: Date;
  timeZone: string;
}): { path: string; markdown: string; title: string; isoDate: string } {
  const bulletLines = formatWorkLogLines(input.content);
  const dp = getDateParts(input.now, input.timeZone);
  const info = getDailyNotePath(input.date, input.now, input.timeZone);

  const lines = [
    "---",
    "tags:",
    "  - daily",
    "aliases: []",
    `title: ${yamlQuote(info.title)}`,
    "description:",
    `created_at: ${dp.isoDateTime}`,
    `modified_at: ${dp.isoDateTime}`,
    "---",
    "",
    "",
    "## 工作记录",
    ...bulletLines,
    "",
    "## 笔记",
    "",
    "![[日期索引.base]]",
    "",
  ];

  return {
    path: info.path,
    markdown: lines.join("\n"),
    title: info.title,
    isoDate: info.isoDate,
  };
}

function updateModifiedAt(markdown: string, modifiedAt: string): string {
  const fmMatch = FRONTMATTER_BLOCK_RE.exec(markdown);
  if (!fmMatch) {
    return markdown;
  }

  const frontmatter = fmMatch[1] ?? "";
  const rest = markdown.slice(fmMatch[0].length);

  let updatedFm: string;
  if (!frontmatter.trim()) {
    updatedFm = `modified_at: ${modifiedAt}`;
  } else if (/^modified_at:/m.test(frontmatter)) {
    updatedFm = frontmatter.replace(/^modified_at:.*$/m, `modified_at: ${modifiedAt}`);
  } else {
    updatedFm = `${frontmatter}\nmodified_at: ${modifiedAt}`;
  }

  return `---\n${updatedFm}\n---${rest}`;
}

function computeOutsideFenceMask(lines: string[], startIdx: number): boolean[] {
  const outside = new Array<boolean>(lines.length).fill(false);
  let activeFence: { char: string; len: number } | null = null;

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!activeFence) {
      if (fenceMatch) {
        const [, fence, rest] = fenceMatch;
        const ch = fence[0];
        if (!(ch === "`" && rest.includes("`"))) {
          activeFence = { char: ch, len: fence.length };
          outside[i] = false;
          continue;
        }
      }
      outside[i] = true;
    } else {
      outside[i] = false;
      if (fenceMatch) {
        const [, fence, rest] = fenceMatch;
        if (fence[0] === activeFence.char && fence.length >= activeFence.len && rest.trim() === "") {
          activeFence = null;
        }
      }
    }
  }

  return outside;
}

export function appendToDailyNote(
  existingMarkdown: string,
  input: { content: string; now: Date; timeZone: string },
): string {
  const bulletLines = formatWorkLogLines(input.content);
  const dp = getDateParts(input.now, input.timeZone);
  const normalized = updateModifiedAt(existingMarkdown.replace(LINE_BREAK_GLOBAL_RE, "\n"), dp.isoDateTime);

  if (normalized.trim() === "") {
    return ["## 工作记录", ...bulletLines, ""].join("\n");
  }

  const fmMatch = FRONTMATTER_BLOCK_RE.exec(normalized);
  const lines = normalized.split("\n");
  const bodyStartIdx = fmMatch ? fmMatch[0].split("\n").length : 0;
  const outsideFence = computeOutsideFenceMask(lines, bodyStartIdx);

  const headingIdx = lines.findIndex(
    (line, idx) => idx >= bodyStartIdx && outsideFence[idx] && /^##\s+工作记录\s*$/.test(line),
  );

  if (headingIdx === -1) {
    const notesIdx = lines.findIndex(
      (line, idx) => idx >= bodyStartIdx && outsideFence[idx] && /^##\s+笔记\s*$/.test(line),
    );
    if (notesIdx !== -1) {
      lines.splice(notesIdx, 0, "## 工作记录", ...bulletLines, "");
    } else {
      while (lines.length > 0 && lines[lines.length - 1] === "") {
        lines.pop();
      }
      if (lines.length > 0) {
        lines.push("");
      }
      lines.push("## 工作记录", ...bulletLines);
    }
    return `${lines.join("\n").replace(/\n+$/, "")}\n`;
  }

  // Find the end of the "## 工作记录" section (next level-2 heading outside fenced code blocks, or EOF)
  let nextSectionIdx = lines.length;
  for (let i = headingIdx + 1; i < lines.length; i++) {
    if (outsideFence[i] && /^##\s+/.test(lines[i])) {
      nextSectionIdx = i;
      break;
    }
  }

  const sectionLines = lines.slice(headingIdx + 1, nextSectionIdx);

  // Check if section only has an empty template bullet like "- " or "-"
  const nonEmptyIndices: number[] = [];
  for (let i = 0; i < sectionLines.length; i++) {
    if (sectionLines[i].trim() !== "") {
      nonEmptyIndices.push(i);
    }
  }

  let updatedSection: string[];
  if (
    nonEmptyIndices.length === 1 &&
    /^-\s*$/.test(sectionLines[nonEmptyIndices[0]].trim())
  ) {
    updatedSection = [...bulletLines];
    if (nextSectionIdx < lines.length) {
      updatedSection.push("");
    }
  } else if (nonEmptyIndices.length === 0) {
    updatedSection = [...bulletLines];
    if (nextSectionIdx < lines.length) {
      updatedSection.push("");
    }
  } else {
    const lastContentIdx = nonEmptyIndices[nonEmptyIndices.length - 1];
    updatedSection = [
      ...sectionLines.slice(0, lastContentIdx + 1),
      ...bulletLines,
      ...sectionLines.slice(lastContentIdx + 1),
    ];
    if (nextSectionIdx < lines.length && updatedSection[updatedSection.length - 1]?.trim() !== "") {
      updatedSection.push("");
    }
  }

  const merged = [
    ...lines.slice(0, headingIdx + 1),
    ...updatedSection,
    ...lines.slice(nextSectionIdx),
  ];

  return `${merged.join("\n").replace(/\n+$/, "")}\n`;
}

export function formatClippingNote(input: {
  url: string;
  title: string;
  author?: string | string[];
  published?: string;
  description?: string;
  tags?: string[];
  markdown: string;
  now: Date;
  timeZone: string;
}): { path: string; markdown: string; title: string } {
  const dp = getDateParts(input.now, input.timeZone);
  const title = input.title.toWellFormed().replace(LINE_BREAK_RUN_RE, " ").trim() || "Untitled";
  const filename = sanitizeFilename(title, `clipping-${dp.hour}${dp.minute}`);
  const filePath = `Clippings/${dp.isoDate}/${filename}.md`;

  const authors = parseAuthors(input.author);
  const published = normalizePublishedDate(input.published, input.timeZone);
  const description = yamlScalar(input.description);

  const fm: string[] = [
    "---",
    `title: ${yamlQuote(title)}`,
    `url: ${yamlScalar(input.url)}`,
  ];

  if (authors.length > 0) {
    fm.push("author:");
    for (const author of authors) {
      fm.push(`  - ${yamlQuote(`[[${author}]]`)}`);
    }
  } else {
    fm.push("author:");
  }

  fm.push(published ? `published: ${published}` : "published:");
  fm.push(description ? `description: ${description}` : "description:");
  fm.push("categories:");
  fm.push('  - "[[Clippings]]"');
  fm.push("topics:");
  fm.push("parent:");
  fm.push(`created_at: ${dp.isoDateTime}`);
  fm.push(`modified_at: ${dp.isoDateTime}`);
  fm.push(...formatTagsLines(input.tags));
  fm.push("---");

  const body = input.markdown.replace(LINE_BREAK_GLOBAL_RE, "\n").trim();
  const startsWithH1 = /^#\s+/.test(body);
  const fullBody = startsWithH1 ? body : `# ${title}\n\n${body}`;

  return {
    path: filePath,
    markdown: `${fm.join("\n")}\n\n${fullBody}\n`,
    title,
  };
}
