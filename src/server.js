import http from "node:http";
import { executeJavaScript } from "./sandbox.js";

const PORT = Number(process.env.PORT || 8080);
const MAX_INPUT_BYTES = 512 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const EXECUTION_TIMEOUT_MS = 5000;

function sendJson(res, statusCode, payload) {
  let body = JSON.stringify(payload);
  if (Buffer.byteLength(body) > MAX_OUTPUT_BYTES) {
    statusCode = 500;
    body = JSON.stringify({ ok: false, error: "Output exceeded 1 MB" });
  }
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

async function readJson(req) {
  const chunks = [];
  let total = 0;

  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_INPUT_BYTES) {
      const error = new Error("Request body exceeded 512 KB");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error("Request body must be valid JSON");
    error.statusCode = 400;
    throw error;
  }
}

function getSource(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw Object.assign(new Error("JSON object expected"), { statusCode: 400 });
  }

  if (![1, 2].includes(body.type)) {
    throw Object.assign(new Error("type must be 1 or 2"), { statusCode: 400 });
  }

  const source = body.type === 1
    ? (body.command ?? body.code)
    : (body.indexJs ?? body.index_js ?? body.code);

  if (typeof source !== "string" || !source.trim()) {
    throw Object.assign(
      new Error(body.type === 1 ? "type 1 requires command (or code)" : "type 2 requires indexJs (or code)"),
      { statusCode: 400 },
    );
  }

  return source;
}

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    sendJson(res, 200, { ok: true, service: "WrameWorkPiston" });
    return;
  }

  if (req.method !== "POST" || req.url !== "/api") {
    sendJson(res, 404, { ok: false, error: "Not found" });
    return;
  }

  const apiToken = process.env.API_TOKEN;
  if (apiToken && req.headers.authorization !== `Bearer ${apiToken}`) {
    sendJson(res, 401, { ok: false, error: "Unauthorized" });
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error("Execution timed out")), EXECUTION_TIMEOUT_MS);
  timeout.unref?.();

  req.on("aborted", () => controller.abort(new Error("Client disconnected")));
  res.on("close", () => {
    if (!res.writableEnded) controller.abort(new Error("Client disconnected"));
  });

  try {
    const body = await readJson(req);
    const source = getSource(body);
    const result = await executeJavaScript(source, {
      timeoutMs: EXECUTION_TIMEOUT_MS,
      signal: controller.signal,
    });

    sendJson(res, 200, { ok: true, type: body.type, ...result });
  } catch (error) {
    const timedOut = controller.signal.aborted || /timed out/i.test(error?.message || "");
    const status = timedOut ? 408 : (error.statusCode || 500);
    sendJson(res, status, {
      ok: false,
      error: timedOut ? "Execution timed out (5 second limit)" : (error?.message || "Execution failed"),
    });
  } finally {
    clearTimeout(timeout);
  }
});

server.requestTimeout = 7000;
server.headersTimeout = 8000;
server.keepAliveTimeout = 5000;

server.listen(PORT, "0.0.0.0", () => {
  process.stdout.write(`WrameWorkPiston listening on 0.0.0.0:${PORT}\n`);
});