import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

const port = 18000 + Math.floor(Math.random() * 20000);
let child;
const base = `http://127.0.0.1:${port}`;

before(async () => {
  child = spawn(process.execPath, ["worker.js"], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(port) },
    stdio: "ignore",
  });

  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited with ${child.exitCode}`);
    try {
      const response = await fetch(`${base}/health`);
      if (response.ok) return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error("server did not become ready");
});

after(() => {
  child?.kill("SIGTERM");
});

test("health endpoint reports service name", async () => {
  const response = await fetch(`${base}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, service: "WrameWorkPiston" });
});

test("type 1 executes JavaScript in a QuickJS context", async () => {
  const response = await fetch(`${base}/api`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: 1, command: "console.log('test'); return 6 * 7;" }),
  });
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.result, 42);
  assert.equal(data.stdout, "test");
});

test("rejects unsupported request types", async () => {
  const response = await fetch(`${base}/api`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: 3, command: "return 1;" }),
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).ok, false);
});
