import { getQuickJS } from "quickjs-emscripten";
import { safeFetch } from "./security.js";

const MAX_LOG_BYTES = 512 * 1024;
const VM_MEMORY_BYTES = 32 * 1024 * 1024;
const VM_STACK_BYTES = 512 * 1024;
let quickJSReady;

function stringifyForLog(value) {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value); } catch { return String(value); }
}

function boundedString(value, maxBytes) {
  const buffer = Buffer.from(String(value), "utf8");
  if (buffer.length <= maxBytes) return buffer.toString("utf8");
  return buffer.subarray(0, maxBytes).toString("utf8") + "\n[truncated]";
}

function installConsole(vm, stdout, stderr) {
  const consoleObject = vm.newObject();
  for (const [name, target] of [["log", stdout], ["info", stdout], ["debug", stdout], ["warn", stderr], ["error", stderr]]) {
    const fn = vm.newFunction(name, (...args) => {
      target.push(args.map((arg) => stringifyForLog(vm.dump(arg))).join(" "));
    });
    vm.setProp(consoleObject, name, fn);
    fn.dispose();
  }
  vm.setProp(vm.global, "console", consoleObject);
  consoleObject.dispose();
}

function installFetch(vm, signal, pending, deferreds) {
  const hostFetch = vm.newFunction("__hostFetch", (urlHandle, initHandle) => {
    const url = vm.getString(urlHandle);
    let init = {};
    if (initHandle && vm.typeof(initHandle) !== "undefined") {
      const dumped = vm.dump(initHandle);
      if (dumped && typeof dumped === "object") init = dumped;
    }

    const deferred = vm.newPromise();
    deferreds.add(deferred);
    let task;
    task = safeFetch(url, init, signal).then((response) => {
      if (signal?.aborted || !vm.alive) return;
      const value = vm.newString(JSON.stringify(response));
      try { deferred.resolve(value); } finally { value.dispose(); }
    }).catch((error) => {
      if (signal?.aborted || !vm.alive) return;
      const value = vm.newError(error?.message || "fetch failed");
      try { deferred.reject(value); } finally { value.dispose(); }
    }).finally(() => {
      pending.delete(task);
      try { vm.runtime.executePendingJobs(); } catch { /* timeout/disposal is handled by the request */ }
    });
    pending.add(task);
    return deferred.handle;
  });

  vm.setProp(vm.global, "__hostFetch", hostFetch);
  hostFetch.dispose();

  const bootstrap = vm.evalCode(`
    globalThis.fetch = async function(input, init = {}) {
      const raw = await __hostFetch(String(input), init);
      const data = JSON.parse(raw);
      const entries = Object.entries(data.headers || {});
      const headers = {
        get(name) {
          const key = String(name).toLowerCase();
          const item = entries.find(([k]) => k.toLowerCase() === key);
          return item ? item[1] : null;
        },
        has(name) { return this.get(name) !== null; },
        entries() { return entries[Symbol.iterator](); },
        forEach(callback) { for (const [key, value] of entries) callback(value, key); }
      };
      let used = false;
      const consume = async (parse) => {
        if (used) throw new TypeError("Body has already been consumed");
        used = true;
        return parse(data.body);
      };
      return {
        ok: data.ok, status: data.status, statusText: data.statusText,
        url: data.url, headers, redirected: false, type: "basic",
        get bodyUsed() { return used; },
        text: () => consume((body) => body),
        json: () => consume((body) => JSON.parse(body)),
        clone() {
          if (used) throw new TypeError("Body has already been consumed");
          return this;
        }
      };
    };
  `);

  if (bootstrap.error) {
    const message = vm.dump(bootstrap.error);
    bootstrap.error.dispose();
    throw new Error(message?.message || String(message));
  }
  bootstrap.value.dispose();
}

async function drainHostTasks(vm, pending, deadline, signal) {
  while (pending.size) {
    if (signal?.aborted || Date.now() >= deadline) throw new Error("Execution timed out");
    await Promise.race([
      Promise.allSettled([...pending]),
      new Promise((resolve) => setTimeout(resolve, 2)),
    ]);
    if (vm.alive) vm.runtime.executePendingJobs();
  }
}

async function awaitQuickJSPromise(vm, promiseHandle, pending, deadline, signal) {
  while (true) {
    if (signal?.aborted || Date.now() >= deadline) throw new Error("Execution timed out");
    vm.runtime.executePendingJobs();
    const state = vm.getPromiseState(promiseHandle);

    if (state.type === "fulfilled") {
      try { return vm.dump(state.value); } finally { if (!state.notAPromise) state.value.dispose(); }
    }
    if (state.type === "rejected") {
      try {
        const error = vm.dump(state.error);
        throw new Error(error?.message || String(error));
      } finally { state.error.dispose(); }
    }

    if (pending.size) {
      await Promise.race([
        Promise.allSettled([...pending]),
        new Promise((resolve) => setTimeout(resolve, 2)),
      ]);
    } else {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  }
}

export async function executeJavaScript(source, { timeoutMs = 5000, signal } = {}) {
  if (!quickJSReady) quickJSReady = getQuickJS();
  const QuickJS = await quickJSReady;
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const stdout = [];
  const stderr = [];
  const pending = new Set();
  const deferreds = new Set();
  const vm = QuickJS.newContext();
  let evaluated;

  try {
    vm.runtime.setMemoryLimit(VM_MEMORY_BYTES);
    vm.runtime.setMaxStackSize(VM_STACK_BYTES);
    vm.runtime.setInterruptHandler(() => Date.now() >= deadline || signal?.aborted === true);
    installConsole(vm, stdout, stderr);
    installFetch(vm, signal, pending, deferreds);

    evaluated = vm.evalCode(`(async () => {\n${source}\n})()`, "user-code.js");
    if (evaluated.error) {
      const error = vm.dump(evaluated.error);
      evaluated.error.dispose();
      throw new Error(error?.message || String(error));
    }

    const value = await awaitQuickJSPromise(vm, evaluated.value, pending, deadline, signal);
    // Drain fire-and-forget fetches before disposing the per-request QuickJS context.
    await drainHostTasks(vm, pending, deadline, signal);
    const result = {
      result: value === undefined ? null : value,
      stdout: boundedString(stdout.join("\n"), MAX_LOG_BYTES),
      stderr: boundedString(stderr.join("\n"), MAX_LOG_BYTES),
      executionTimeMs: Date.now() - startedAt,
    };
    const encoded = JSON.stringify(result);
    if (Buffer.byteLength(encoded) > 1024 * 1024) throw new Error("Execution output exceeded 1 MB");
    return result;
  } finally {
    if (evaluated?.value) evaluated.value.dispose();
    for (const task of pending) void task.catch(() => {});
    for (const deferred of deferreds) {
      try { deferred.dispose(); } catch { /* context disposal releases remaining VM values */ }
    }
    vm.dispose();
  }
}
