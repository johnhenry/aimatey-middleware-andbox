/**
 * Convert tool definitions to sandbox capabilities and code preambles.
 */

/**
 * Convert an array of tool definitions into sandbox capabilities.
 * Each tool becomes a capability that calls executeToolFn.
 *
 * andbox (0.0.10+) runs a capability with `this.signal`, an `AbortSignal`
 * that aborts when the sandbox Worker is terminated (timeout, an aborted
 * `evaluate()`, `dispose()`). It is passed on to `executeToolFn` as
 * `options.signal` so a tool can cancel work in flight; it is `undefined`
 * when the capability is not called by andbox.
 *
 * @param {Array<{name: string, description?: string, parameters?: object}>} tools
 * @param {(name: string, params: object, options: {signal?: AbortSignal}) => Promise<any>} executeToolFn
 * @returns {Record<string, Function>}
 */
export function toolsToCapabilities(tools, executeToolFn) {
  const caps = {};
  for (const tool of tools) {
    // A `function`, not an arrow: andbox supplies the signal as `this.signal`.
    caps[tool.name] = async function (params = {}) {
      const signal = this?.signal instanceof AbortSignal ? this.signal : undefined;
      return executeToolFn(tool.name, params, { signal });
    };
  }
  return caps;
}

// Words that cannot be used as a function name in the generated preamble.
const RESERVED_WORDS = new Set([
  'arguments', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'enum', 'eval', 'export', 'extends', 'false', 'finally',
  'for', 'function', 'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'let',
  'new', 'null', 'package', 'private', 'protected', 'public', 'return', 'static', 'super',
  'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
]);
const IDENTIFIER_RE = /^[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*$/u;

/**
 * The name sandboxed code calls a tool by: the tool's own name when it is a
 * JavaScript identifier, otherwise that name with every character an
 * identifier cannot hold replaced by `_` (`get-weather` → `get_weather`,
 * `fs.read` → `fs_read`), and a leading `_` added when the result would
 * start with a digit or be a reserved word (`delete` → `_delete`).
 *
 * @param {string} name
 * @returns {string}
 */
function toolFunctionName(name) {
  let id = String(name);
  if (!IDENTIFIER_RE.test(id)) {
    id = id.replace(/[^\p{ID_Continue}$\u200c\u200d]/gu, '_');
    if (!IDENTIFIER_RE.test(id)) id = '_' + id;
  }
  if (RESERVED_WORDS.has(id)) id = '_' + id;
  return id;
}

/**
 * Generate a code preamble that creates local function stubs for each tool.
 * These stubs call host.call() to route back to the host.
 *
 * A tool whose name is not a JavaScript identifier (`get-weather`,
 * `fs.read`) gets a stub under an identifier-safe alias (`get_weather`,
 * `fs_read`); it stays reachable under its real name through
 * `host.call('get-weather', params)`. When two tools would end up with the
 * same function name, the tool whose own name it is keeps it (otherwise the
 * first one listed) and the other has no stub.
 *
 * Each stub returns a promise that records whether the code ever looked at
 * it (`await`, `.then()`, `.catch()`, `Promise.all()`, passing it to
 * `print()`). `__tools.settle()` -- which the middleware runs after a block
 * -- waits for the calls nobody looked at and throws the first failure among
 * them, so a tool call the model forgot to `await` cannot fail silently.
 *
 * @param {Array<{name: string}>} tools
 * @returns {string}
 */
export function toolsToPreamble(tools) {
  const lines = [];

  lines.push(`const __tools = (() => {
  const calls = [];
  class ToolCall extends Promise {
    static get [Symbol.species]() { return Promise; }
    then(onFulfilled, onRejected) { this.observed = true; return super.then(onFulfilled, onRejected); }
  }
  return {
    call(name, params) {
      const call = new ToolCall((resolve) => resolve(host.call(name, params || {})));
      Promise.prototype.then.call(call, undefined, () => {});
      calls.push(call);
      return call;
    },
    async settle() {
      for (const call of calls) {
        if (!call.observed) await call;
      }
    },
  };
})();`);

  const names = new Set();
  const stubs = [];
  // Names that are already identifiers first, so an alias never takes one.
  const ordered = [
    ...tools.filter(tool => toolFunctionName(tool.name) === String(tool.name)),
    ...tools.filter(tool => toolFunctionName(tool.name) !== String(tool.name)),
  ];
  for (const tool of ordered) {
    const fnName = toolFunctionName(tool.name);
    if (names.has(fnName)) continue;
    names.add(fnName);
    stubs.push(`function ${fnName}(params) { return __tools.call(${JSON.stringify(String(tool.name))}, params); }`);
  }
  lines.push(...stubs);

  // Add print() helper
  lines.push(`async function print(...args) {
  const resolved = [];
  for (const a of args) {
    if (a && typeof a === 'object' && typeof a.then === 'function') resolved.push(await a);
    else resolved.push(a);
  }
  const msg = resolved.map(v => typeof v === 'object' && v !== null ? JSON.stringify(v, null, 2) : String(v)).join(' ');
  console.log(msg);
  return msg;
}`);

  return lines.join('\n');
}
