import { loadConfig } from "./config.js";
import { GitHubVaultStore } from "./github.js";
import { createHttpServer } from "./server.js";
import { InboxService } from "./tools.js";

const config = loadConfig();

const store = new GitHubVaultStore({
  token: config.githubToken,
  owner: config.githubOwner,
  repo: config.githubRepo,
  branch: config.githubBranch,
});

const service = new InboxService({
  store,
  timeZone: config.timezone,
  clipperOptions: {
    timeoutMs: config.clipTimeoutMs,
    minContentLength: config.clipMinLength,
    webDefuddleBaseUrl: config.webDefuddleBaseUrl,
  },
});

const server = createHttpServer({
  apiToken: config.apiToken,
  service,
});

server.listen(config.port, config.host, () => {
  console.log(
    `obsidian-inbox listening on http://${config.host}:${config.port} -> ${config.githubOwner}/${config.githubRepo}@${config.githubBranch}`,
  );
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down...`);
  setTimeout(() => {
    console.error("Forced shutdown after timeout");
    process.exit(1);
  }, 10_000).unref();
  server.closeIdleConnections();
  server.close(() => {
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
