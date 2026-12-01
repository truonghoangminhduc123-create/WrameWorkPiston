import { getQuickJS } from "quickjs-emscripten";
import { safeFetch } from "./security.js";

const MAX_LOG_BYTES = 512 * 1024;
const VM_MEMORY_BYTES = 32 * 1024 * 1024;
const VM_STACK_BYTES = 512 * 1024;

let quickJSReady;

function stringifyForLog(value) {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function boundedString(value, maxBytes) {
  const buffer = Buffer.from(String(value), "utf8");
  if (buffer.length <= maxBytes) return buffer.toString("utf8");
  return buffer.subarray(0, maxBytes).toString("utf8") + "\n[truncated]";
}

function installConsole(vm, stdout, stderr) {
  const consoleObject = vm.newObject();

  for (const [name, target] of [["log", stdout], ["info", stdout], ["warn", stderr], ["error", stderr], ["debug", stdout]]) {
    const fn = vm.newFunction(name, (...args) => {
      const line = args.map((arg) => stringifyForLog(vm.dump(arg))).join(" ");
      target.push(line);
    });
    vm.setProp(consoleObject, name, fn);
    fn.dispose();
  }

  vm.setProp(vm.global, "console", consoleObject);
  consoleObject.dispose();
}

function installFetch(vm, signal, pending) {
  const hostFetch = vm.newFunction("__hostFetch", (urlHandle, initHandle) => {
    const url = vm.getString(urlHandle);
    let init = {};
    if (initHandle && vm.typeof(initHandle) !== "undefined") {
      const dumped = vm.dump(initHandle);
      if (dumped && typeof dumped === "object") init = dumped;
    }

    const deferred = vm.newPromise();
    let task;
    task = safeFetch(url, init, signal)
      .then((response) => {
        deferred.resolve(vm.newString(JSON.stringify(response)));
        vm.runtime.executePendingJobs();
      })
      .catch((error) => {
        deferred.reject(vm.newError(error?.message || "fetch failed"));
        vm.runtime.executePendingJobs();
      })
      .finally(() => pending.delete(task));

    pending.add(task);
    return deferred.handle;
  });

  vm.setProp(vm.global, "__hostFetch", hostFetch);
  hostFetch.dispose();

  const bootstrap = vm.evalCode(`
    globalThis.fetch = async function(input, init = {}) {
      const raw = await __hostFetch(String(input), init);
      const data = JSON.parse(raw);
      const headerEntries = Object.entries(data.headers || {});
      const headers = {
        get(name) {
          const key = String(name).toLowerCase();
          const found = headerEntries.find(([k]) => k.toLowerCase() === key);
          return found ? found[1] : null;
        },
        entries() { return headerEntries[Symbol.iterator](); },
        forEach(callback) { for (const [key, value] of headerEntries) callback(value, key); }
      };
      return {
        ok: data.ok,
        status: data.status,
        statusText: data.statusText,
        url: data.url,
        headers,
        redirected: false,
        type: "basic",
        bodyUsed: false,
        text: async () => data.body,
        json: async () => JSON.parse(data.body),
        clone() { return this; }
      };
    };
  `);

  if (bootstrap.error) {
    const message = vm.dump(bootstrap.error);
    bootstrap.error.dispose();
    throw new Error(String(message));
  }
  bootstrap.value.dispose();
}

async function settlePending(pending, deadline) {
  while (pending.size) {
    if (Date.now() >= deadline) throw new Error("Execution timed out");
    await Promise.race([
      Promise.allSettled([...pending]),
      new Promise((resolve) => setTimeout(resolve, Math.max(1, deadline - Date.now()))),
    ]);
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
  const vm = QuickJS.newContext();

  try {
    vm.runtime.setMemoryLimit(VM_MEMORY_BYTES);
    vm.runtime.setMaxStackSize(VM_STACK_BYTES);
    vm.runtime.setInterruptHandler(() => Date.now() >= deadline || signal?.aborted === true);

    installConsole(vm, stdout, stderr);
    installFetch(vm, signal, pending);

    const wrapped = `(async () => {\n${source}\n})()`;
    const evaluated = vm.evalCode(wrapped, "user-code.js");
    if (evaluated.error) {
      const error = vm.dump(evaluated.error);
      evaluated.error.dispose();
      throw new Error(error?.message || String(error));
    }

    let value;
    try {
      const settled = await vm.resolvePromise(evaluated.value);
      if (settled.error) {
        const error = vm.dump(settled.error);
        settled.error.dispose();
        throw new Error(error?.message || String(error));
      }
      value = vm.dump(settled.value);
      settled.value.dispose();
    } finally {
      evaluated.value.dispose();
    }

    await settlePending(pending, deadline);
    if (signal?.aborted || Date.now() >= deadline) throw new Error("Execution timed out");

    const result = {
      result: value === undefined ? null : value,
      stdout: boundedString(stdout.join("\n"), MAX_LOG_BYTES),
      stderr: boundedString(stderr.join("\n"), MAX_LOG_BYTES),
      executionTimeMs: Date.now() - startedAt,
    };

    const encoded = JSON.stringify(result);
    if (Buffer.byteLength(encoded) > 1024 * 1024) {
      throw new Error("Execution output exceeded 1 MB");
    }
    return result;
  } finally {
    for (const task of pending) {
      // The shared request signal is aborted by the HTTP handler on timeout/disconnect.
      void task.catch(() => {});
    }
    vm.dispose();
  }
}