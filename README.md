# WrameWork Read Tool for AI

A Cloudflare Worker with two GET endpoints for AI agents:

- `/?search=minecraft` — scrape HTML search result pages from Google, Bing, DuckDuckGo, and up to five healthy public SearXNG instances. SearXNG is queried like a normal website; its JSON/API output is not used.
- `/?read=https%3A%2F%2Fexample.com` — fetch a web page and extract title, short description, DNS-resolved IPv4 address, and readable text.

This is a read/search proxy, not a framework and not a JavaScript execution service.

## Search example

```text
https://YOUR-WORKER.workers.dev/?search=minecraft
```

Output shape:

```text
Search "minecraft" | 1.24 seconds

-- Google --
https://example.com/result-1
https://example.com/result-2

-- Bing --
Empty
Error 403

-- DuckDuckGo --
https://example.org/result

-- Found 73 SearXNG instance, used 5 --
https://example.net/result
```

## Read example

```text
https://YOUR-WORKER.workers.dev/?read=https%3A%2F%2Fexample.com
```

Output shape:

```text
Website title: Example Domain
Website short desc: Example domain description
Website ip: 93.184.216.34
-- Text grabbed --
Example Domain
This domain is for use in illustrative examples...
```

The number of discovered SearXNG instances and returned URLs depends on the live instance directory and which instances respond during a request.

## Request behavior

- GET only; use either search or read per request.
- Application wall-clock budget is approximately 5 seconds.
- Search providers are queried independently. Results from successful providers are kept even if another provider fails.
- No search/read result cache or persistent result storage is used.
- Read text is capped at 60,000 characters.
- Search HTML parsing is capped at 350 KB per provider.
- If a provider fails, its section is shown as Empty and includes an HTTP error code when one is available. The whole search does not fail just because one provider fails.

## Search implementation

Google, Bing, DuckDuckGo, and SearXNG are requested as HTML pages with browser-like request headers. SearXNG instances are discovered from the public searx.space instance directory, then their normal HTML search pages are parsed. The SearXNG JSON search API is not used.

Search engines may block automated requests, change their HTML, show CAPTCHAs, or rate-limit shared Worker egress IPs. The output is best-effort, not a guarantee that every engine will return results on every request.

## Read implementation and headless browser

The default reader uses Cloudflare Workers Fetch plus lightweight HTML parsing. It does not execute website JavaScript. It prefers main/article text and otherwise extracts text from the fetched HTML.

An optional Cloudflare Browser Run binding is supported for pages that block ordinary fetches or return almost no static text. When configured, the Worker can retry blocked search providers and pages using Puppeteer connected to Cloudflare-managed Chromium.

**Chromium/Blink is not compiled into worker.js.** Browser Run is a separate managed browser service. Cloudflare's current Free allowance is 10 browser-minutes per day and up to three concurrent browser sessions; there are also browser-start rate limits. It is not unlimited free headless browsing. See:
- https://developers.cloudflare.com/browser-run/limits/
- https://developers.cloudflare.com/browser-run/pricing/

Without the Browser Run binding, normal HTTP read/search still works. JavaScript-heavy and bot-protected sites may return incomplete text.

## Optional authentication

Set a Worker secret named API_TOKEN to require the HTTP header Authorization: Bearer YOUR_TOKEN for both search and read. Leave it unset only if the endpoint is intentionally public. Do not put the token in the query string.

## Security notes

- Only HTTP and HTTPS URLs are accepted for read.
- URL credentials, localhost, common private IPv4 ranges, local hostnames, and DNS answers in private IPv4 ranges are blocked.
- This is best-effort SSRF protection, not a network-level egress firewall. DNS rebinding and advanced IPv6/mapped-address cases require stronger controls.
- Do not expose an unrestricted public proxy to unknown users. Add authentication, per-client quotas, and rate limits if the endpoint will be widely shared.
- Avoid putting secrets in query strings because URLs can appear in logs and browser history.

## Build a single worker.js with GitHub Actions

Requires Node.js 22+ for local builds.

```bash
npm install
npm run ci
```

On each push to main, GitHub Actions:
1. Checks JavaScript syntax.
2. Runs parser/security tests.
3. Bundles the complete Worker into one file named worker.js.
4. Uploads the file as the artifact `wramework-read-tool-worker`.

To download it:
1. Open the repository Actions tab.
2. Open the latest successful Build Worker run.
3. Download the `wramework-read-tool-worker` artifact.
4. Extract worker.js.

The bundle is JavaScript, not a Chromium/WASM binary. No browser engine is compiled into it.

## Deploy to Cloudflare Workers

### Dashboard upload

1. Open https://dash.cloudflare.com/ and go to Workers & Pages.
2. Create a Worker.
3. Choose Edit code / Upload and provide the generated worker.js.
4. Deploy.
5. Test:
   - `https://YOUR-WORKER.workers.dev/?search=minecraft`
   - `https://YOUR-WORKER.workers.dev/?read=https%3A%2F%2Fexample.com`

### Wrangler

The included wrangler.toml declares the optional Browser Run binding named BROWSER. To use the binding, enable Browser Run for the account and keep the binding configuration. If you do not want Browser Run, remove the browser binding block from wrangler.toml before deploying.

After downloading the Actions artifact into the repository root:

```bash
npm install
npx wrangler deploy
```

## License

MIT
