# WrameWorkPiston

A lightweight HTTP JavaScript execution API for AI agents. Each request runs in a fresh QuickJS context (WebAssembly), with captured console output, bounded memory/stack, a five-second execution deadline, and a restricted HTTP(S) `fetch()` bridge.

> **Security:** This is an execution service, not a complete multi-tenant security boundary. Do not expose it publicly without authentication, quotas, rate limiting, monitoring, and network-level egress controls. The fetch bridge blocks private/local destinations and pins resolved DNS addresses, but application-level SSRF checks are not a substitute for network egress policy.

## API

### `POST /api`

Send `Content-Type: application/json`.

**Type 1 — command**

```json
{
  "type": 1,
  "command": "console.log('hello'); return 6 * 7;"
}
```

**Type 2 — complete script / index.js contents**

```json
{
  "type": 2,
  "indexJs": "console.log('agent started');\nconst response = await fetch('https://example.com');\nreturn (await response.text()).slice(0, 80);"
}
```

The `code` property is also accepted as an alias for `command` (type 1) or `indexJs` (type 2).

Submitted source is evaluated inside an async function. Top-level `await` is supported. ES module `import` / `export` statements are not supported in this first version.

Successful response:

```json
{
  "ok": true,
  "type": 1,
  "result": 42,
  "stdout": "hello",
  "stderr": "",
  "executionTimeMs": 12
}
```

Errors return `{ "ok": false, "error": "..." }`.

### Limits

| Resource | Limit |
| --- | ---: |
| Request JSON body | 512 KB |
| Response JSON body | 1 MB |
| Execution deadline | 5 seconds |
| QuickJS heap per request | 32 MB |
| QuickJS stack per request | 512 KB |
| Outbound fetch response body | 1 MB |
| Redirects | 3 maximum |

The QuickJS WebAssembly module is initialized once per Node process, but every API request receives a new QuickJS context. Node's HTTP server can reuse its Cloud Run instance between requests.

### Available guest APIs

- Standard QuickJS JavaScript built-ins.
- `console.log/info/debug` captured in `stdout`.
- `console.warn/error` captured in `stderr`.
- `fetch(url, init)` for HTTP and HTTPS.
- No Node.js `process`, `require`, filesystem, shell, browser, or DOM APIs are exposed to guest JavaScript.

The fetch implementation supports common HTTP methods, string/JSON request bodies, `text()`, `json()`, and basic response header access. It is not a full WHATWG Fetch implementation: streams, FormData, Blob, cookies, WebSockets, and browser CORS behavior are not implemented.

## Authentication

Set the environment variable `API_TOKEN` to require this header on `POST /api`:

```
Authorization: Bearer YOUR_TOKEN
```

The `/health` endpoint remains public. If `API_TOKEN` is unset, the execution endpoint has no application-level authentication. Never commit a real token to Git; use Google Secret Manager or another secret store.

## Run locally

Requires Node.js 22 or newer.

```bash
npm install
npm run check
npm test
npm start
```

The service listens on port 8080 by default.

Health check:

```bash
curl http://localhost:8080/health
```

Execute code:

```bash
curl -s http://localhost:8080/api \
  -H 'content-type: application/json' \
  -d '{"type":1,"command":"console.log(\"hello\"); return 6 * 7;"}'
```

If `API_TOKEN` is set, add `-H 'authorization: Bearer YOUR_TOKEN'`.

## Deploy to Google Cloud Run

1. Select a Google Cloud project and enable Cloud Run and Cloud Build.
2. From the repository root, run:

```bash
gcloud run deploy wrameworkpiston \
  --source . \
  --region asia-southeast1 \
  --concurrency 1 \
  --cpu 1 \
  --memory 512Mi \
  --timeout 10s \
  --min 0
```

3. Configure `API_TOKEN` through Secret Manager before allowing public traffic. For a private service, use Cloud Run IAM and omit public access.

The Cloud Run request timeout is an infrastructure ceiling, not a guarantee of end-to-end latency. Cold starts and network fetches add latency. Billing, free-tier eligibility, and payment-method requirements depend on the Google Cloud account and current terms; this project does not guarantee no-card deployment.

### Production checklist

- Require `API_TOKEN` or Cloud Run IAM.
- Put rate limits and per-caller quotas in front of execution.
- Set a maximum instance count appropriate to your budget.
- Keep ingress and outbound network access as restricted as possible.
- Monitor memory, latency, errors, and outbound traffic.
- Do not treat the application SSRF filter as a replacement for network egress controls.

## Checks

GitHub Actions runs `npm run check` and `npm test` on pushes and pull requests to `main`.

## License

MIT.
