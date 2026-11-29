import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { AppError } from "./errors.js";
import { createMcpServer } from "./mcp.js";
import type { InboxService } from "./tools.js";

const MAX_BODY_BYTES = 512 * 1024; // 512 KB

export interface HttpServerOptions {
  apiToken: string;
  service: InboxService;
}

function sha256(input: string): Buffer {
  return createHash("sha256").update(input, "utf8").digest();
}

function isAuthorized(req: IncomingMessage, expectedToken: string): boolean {
  const header = req.headers.authorization;
  if (!header) {
    return false;
  }
  const match = /^bearer\s+(.+)$/i.exec(header.trim());
  if (!match) {
    return false;
  }
  const provided = match[1].trim();
  if (!provided) return false;
  return timingSafeEqual(sha256(provided), sha256(expectedToken));
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  options?: { headOnly?: boolean },
): void {
  if (res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
  });
  if (options?.headOnly) {
    res.end();
    return;
  }
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    total += buf.byteLength;
    if (total > MAX_BODY_BYTES) {
      throw new AppError(413, "PAYLOAD_TOO_LARGE", `Request body exceeds ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    throw new AppError(400, "EMPTY_BODY", "Request body must be a JSON object");
  }

  try {
    return JSON.parse(raw);
  } catch {
    throw new AppError(400, "INVALID_JSON", "Malformed JSON request body");
  }
}

export function createHttpServer(options: HttpServerOptions): Server {
  const { apiToken, service } = options;

  return createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const parsedUrl = new URL(req.url ?? "/", "http://localhost");
    const { pathname, searchParams } = parsedUrl;

    try {
      if ((method === "GET" || method === "HEAD") && pathname === "/health") {
        sendJson(res, 200, { ok: true }, { headOnly: method === "HEAD" });
        return;
      }

      if (!isAuthorized(req, apiToken)) {
        res.setHeader("WWW-Authenticate", 'Bearer realm="obsidian-inbox"');
        sendJson(res, 401, {
          ok: false,
          error: { code: "UNAUTHORIZED", message: "Missing or invalid Bearer token" },
        });
        return;
      }

      if (pathname === "/mcp") {
        if (method !== "POST") {
          res.setHeader("Allow", "POST");
          sendJson(res, 405, {
            jsonrpc: "2.0",
            error: { code: -32000, message: "Method not allowed. Use POST /mcp." },
            id: null,
          });
          return;
        }

        let body: unknown;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          if (err instanceof AppError && (err.code === "EMPTY_BODY" || err.code === "INVALID_JSON")) {
            sendJson(res, 400, {
              jsonrpc: "2.0",
              error: { code: -32700, message: `Parse error: ${err.message}` },
              id: null,
            });
            return;
          }
          throw err;
        }

        const mcpServer = createMcpServer(service);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
        });

        let cleanedUp = false;
        const cleanup = () => {
          if (cleanedUp) return;
          cleanedUp = true;
          void mcpServer.close().catch(() => {});
          void transport.close().catch(() => {});
        };
        res.on("close", cleanup);

        try {
          await mcpServer.connect(transport);
          await transport.handleRequest(req, res, body);
        } catch (err) {
          cleanup();
          throw err;
        }
        return;
      }

      if (method === "POST" && pathname === "/api/extract") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const result = await service.extractUrl(body as never);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === "POST" && pathname === "/api/fleeting") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const result = await service.addFleeting(body as never);
        sendJson(res, 201, { ok: true, ...result });
        return;
      }

      if (method === "GET" && pathname === "/api/daily") {
        const date = searchParams.get("date") ?? undefined;
        const result = await service.getDaily({ date });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === "POST" && pathname === "/api/daily") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const result = await service.appendDaily(body as never);
        sendJson(res, result.action === "created" ? 201 : 200, { ok: true, ...result });
        return;
      }

      if (method === "POST" && pathname === "/api/clipping") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const result = await service.addClipping(body as never);
        sendJson(res, result.action === "created" ? 201 : 200, { ok: true, ...result });
        return;
      }

      if (method === "GET" && pathname === "/api/recent") {
        const typeParam = searchParams.get("type") ?? undefined;
        const limitRaw = searchParams.get("limit");
        const readPath = searchParams.get("readPath") ?? undefined;
        let limit: number | undefined;
        if (limitRaw !== null) {
          if (!/^\d+$/.test(limitRaw.trim())) {
            throw new AppError(400, "VALIDATION_ERROR", "limit must be a positive integer");
          }
          limit = Number.parseInt(limitRaw, 10);
        }
        const result = await service.listRecentInbox({
          type: typeParam as never,
          limit,
          readPath,
        });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      sendJson(res, 404, {
        ok: false,
        error: { code: "NOT_FOUND", message: `Route not found: ${method} ${pathname}` },
      });
    } catch (err) {
      if (err instanceof AppError) {
        if (err.statusCode === 413) {
          res.setHeader("Connection", "close");
          res.once("finish", () => {
            req.destroy();
          });
        }
        sendJson(res, err.statusCode, {
          ok: false,
          error: { code: err.code, message: err.message },
        });
        return;
      }

      console.error("[obsidian-inbox] Unhandled error:", err);
      sendJson(res, 500, {
        ok: false,
        error: { code: "INTERNAL_ERROR", message: "Internal server error" },
      });
    }
  });
}
