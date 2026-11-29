import { existsSync } from "node:fs";

export interface AppConfig {
  host: string;
  port: number;
  apiToken: string;
  githubToken: string;
  githubOwner: string;
  githubRepo: string;
  githubBranch: string;
  timezone: string;
  clipTimeoutMs: number;
  clipMinLength: number;
  webDefuddleBaseUrl: string;
}

function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function parsePositiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number, max?: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid positive integer for ${name}: ${raw}`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || (max !== undefined && parsed > max)) {
    const bound = max !== undefined ? ` (1..${max})` : "";
    throw new Error(`Invalid positive integer${bound} for ${name}: ${raw}`);
  }
  return parsed;
}

function validateTimeZone(timeZone: string): string {
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone });
    return timeZone;
  } catch {
    throw new Error(`Invalid IANA timezone for TIMEZONE: ${timeZone}`);
  }
}

function parseWebDefuddleBaseUrl(raw: string | undefined): string {
  if (raw === undefined) {
    return "https://defuddle.md";
  }
  const trimmed = raw.trim();
  if (!trimmed || /^(off|none|false)$/i.test(trimmed)) {
    return "";
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid URL for WEB_DEFUDDLE_BASE_URL: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`WEB_DEFUDDLE_BASE_URL must use http or https: ${raw}`);
  }
  return parsed.toString().replace(/\/+$/, "");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, loadDotEnv = env === process.env): AppConfig {
  if (loadDotEnv && existsSync(".env") && typeof process.loadEnvFile === "function") {
    process.loadEnvFile(".env");
  }

  return {
    host: env.HOST?.trim() || "0.0.0.0",
    port: parsePositiveInt(env, "PORT", 3000, 65535),
    apiToken: requiredEnv(env, "API_TOKEN"),
    githubToken: requiredEnv(env, "GITHUB_TOKEN"),
    githubOwner: requiredEnv(env, "GITHUB_OWNER"),
    githubRepo: requiredEnv(env, "GITHUB_REPO"),
    githubBranch: env.GITHUB_BRANCH?.trim() || "main",
    timezone: validateTimeZone(env.TIMEZONE?.trim() || "Asia/Shanghai"),
    clipTimeoutMs: parsePositiveInt(env, "CLIP_TIMEOUT_MS", 15000),
    clipMinLength: parsePositiveInt(env, "CLIP_MIN_LENGTH", 80),
    webDefuddleBaseUrl: parseWebDefuddleBaseUrl(env.WEB_DEFUDDLE_BASE_URL),
  };
}
