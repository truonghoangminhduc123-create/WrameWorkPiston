import dns from "node:dns/promises";
import net from "node:net";
import ipaddr from "ipaddr.js";
import { Agent } from "undici";

const MAX_REDIRECTS = 3;
const MAX_FETCH_BYTES = 1024 * 1024;
const BLOCKED_HOSTS = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.google",
  "metadata",
]);

function isPublicAddress(address) {
  try {
    const parsed = ipaddr.parse(address);
    return parsed.range() === "unicast";
  } catch {
    return false;
  }
}

function validateHostname(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host || BLOCKED_HOSTS.has(host) || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw new Error("Outbound request blocked: private or local hostname");
  }
}

async function resolvePublicAddresses(hostname) {
  validateHostname(hostname);

  if (net.isIP(hostname)) {
    if (!isPublicAddress(hostname)) {
      throw new Error("Outbound request blocked: non-public IP address");
    }
    return [{ address: hostname, family: net.isIP(hostname) }];
  }

  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  if (!records.length || records.some((record) => !isPublicAddress(record.address))) {
    throw new Error("Outbound request blocked: hostname resolves to a non-public IP");
  }
  return records;
}

function createPinnedAgent(records) {
  return new Agent({
    connect: {
      lookup(_hostname, options, callback) {
        if (options?.all) {
          callback(null, records);
          return;
        }
        callback(null, records[0].address, records[0].family);
      },
    },
  });
}

function normalizeHeaders(headers) {
  const output = {};
  for (const [key, value] of headers.entries()) {
    output[key] = value;
  }
  return output;
}

async function readLimitedBody(response, signal) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;

  try {
    while (true) {
      if (signal.aborted) throw new Error("Execution timed out");
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_FETCH_BYTES) {
        await reader.cancel();
        throw new Error("Fetch response exceeded 1 MB");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks).toString("utf8");
}

export async function safeFetch(input, init = {}, signal) {
  let current;
  try {
    current = new URL(input);
  } catch {
    throw new Error("fetch() requires a valid absolute URL");
  }

  if (!["http:", "https:"].includes(current.protocol)) {
    throw new Error("Only HTTP and HTTPS URLs are allowed");
  }
  if (current.username || current.password) {
    throw new Error("URL credentials are not allowed");
  }

  const method = String(init.method || "GET").toUpperCase();
  if (!/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(method)) {
    throw new Error("HTTP method is not allowed");
  }

  let headers = init.headers || {};
  if (Array.isArray(headers)) headers = Object.fromEntries(headers);
  if (typeof headers !== "object" || headers === null) {
    throw new Error("fetch headers must be an object or array");
  }

  let body = init.body;
  if (body !== undefined && body !== null && typeof body !== "string") {
    body = JSON.stringify(body);
  }
  if (typeof body === "string" && Buffer.byteLength(body) > MAX_FETCH_BYTES) {
    throw new Error("Fetch request body exceeded 1 MB");
  }

  for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect += 1) {
    const records = await resolvePublicAddresses(current.hostname);
    const agent = createPinnedAgent(records);
    let response;

    try {
      response = await fetch(current, {
        method,
        headers,
        body: method === "GET" || method === "HEAD" ? undefined : body,
        redirect: "manual",
        signal,
        dispatcher: agent,
      });
    } finally {
      // Keep the dispatcher alive until the response body has been consumed below.
      if (!response) await agent.close();
    }

    if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.has("location")) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      await agent.close();
      if (redirect === MAX_REDIRECTS) throw new Error("Too many redirects");
      current = new URL(location, current);
      if (!["http:", "https:"].includes(current.protocol) || current.username || current.password) {
        throw new Error("Redirect target is not allowed");
      }
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
        body = undefined;
      }
      continue;
    }

    try {
      const text = method === "HEAD" ? "" : await readLimitedBody(response, signal);
      return {
        status: response.status,
        statusText: response.statusText,
        ok: response.ok,
        url: current.href,
        headers: normalizeHeaders(response.headers),
        body: text,
      };
    } finally {
      await agent.close();
    }
  }

  throw new Error("Fetch failed");
}