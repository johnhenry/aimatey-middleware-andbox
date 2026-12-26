# @johnhenry/aimatey-middleware-andbox

[![npm version](https://img.shields.io/npm/v/%40johnhenry%2Faimatey-middleware-andbox.svg)](https://www.npmjs.com/package/@johnhenry/aimatey-middleware-andbox)
[![CI](https://github.com/johnhenry/aimatey-middleware-andbox/actions/workflows/ci.yml/badge.svg)](https://github.com/johnhenry/aimatey-middleware-andbox/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/%40johnhenry%2Faimatey-middleware-andbox.svg)](LICENSE)

Full documentation: [opensource.johnhenry.me/aimatey-middleware-andbox](https://opensource.johnhenry.me/aimatey-middleware-andbox/)

> **Note:** Previously published as `ai-matey-middleware-andbox@0.1.1`.

[aimatey](https://github.com/johnhenry/aimatey) middleware for code-based tool execution via the [@johnhenry/andbox](https://github.com/johnhenry/andbox) sandbox.

LLMs that don't support native tool calling can still use tools by writing code. This middleware intercepts LLM responses, extracts fenced code blocks, adapts common Python-isms to JavaScript, and executes them in a sandboxed environment with tool stubs injected as callable functions.

## Contents

- [Install](#install)
- [Usage](#usage)
- [Using with an aimatey Bridge](#using-with-an-aimatey-bridge)
- [API](#api)
- [Security model](#security-model)
- [Family](#family)
- [License](#license)

## Install

```bash
npm install @johnhenry/aimatey-middleware-andbox
```

**Peer dependency:** This package requires `@johnhenry/andbox` (`>=0.1.0`) to be installed separately. It works under plain Node 26 (andbox's default worker mode runs on `node:worker_threads` when there is no global `Worker`) as well as in browsers:

```bash
npm install @johnhenry/andbox
```

TypeScript type declarations (`src/index.d.ts`) ship with the package --
no `@types/*` install or local shims needed.

## Usage

andbox only accepts `capabilities` (the functions reachable from sandboxed
code via `host.call(name, ...)`) at `createSandbox({ capabilities })` time --
there is no way to attach them later. So this middleware needs *either* the
andbox `createSandbox` factory itself (and it will create the sandbox for
you, wired to your tools), *or* an already-built sandbox that you created
with the capabilities already set. The factory form is recommended:

```js
import { createCodeExecutionMiddleware } from '@johnhenry/aimatey-middleware-andbox';
import { createSandbox } from '@johnhenry/andbox';

const tools = [
  { name: 'fetch_data', description: 'Fetch data from a URL', parameters: { url: { type: 'string' } } },
  { name: 'save_file', description: 'Save content to a file', parameters: { path: { type: 'string' }, content: { type: 'string' } } },
];

const middleware = createCodeExecutionMiddleware({
  createSandbox,       // andbox's factory -- the middleware calls this itself
  tools,
  executeToolFn: async (name, params) => {
    // Route to your actual tool implementations
    console.log(`Executing tool: ${name}`, params);
    return { success: true, output: 'done' };
  },
  maxResultLength: 4096,
  timeoutMs: 30000,
});

// Use with an aimatey Bridge (see "Using with an aimatey Bridge" below)
// bridge.use(toBridgeMiddleware(middleware), { name: 'andbox' });
```

If you need full control over the sandbox (custom `importMap`, `policy`,
`onConsole`, etc.), build it yourself with `toolsToCapabilities()` and pass
the instance as `sandbox` instead -- the middleware will use it as-is and
will **not** be able to add capabilities to it later:

```js
import { createCodeExecutionMiddleware, toolsToCapabilities } from '@johnhenry/aimatey-middleware-andbox';
import { createSandbox } from '@johnhenry/andbox';

const executeToolFn = async (name, params) => ({ success: true });
const sandbox = await createSandbox({
  capabilities: toolsToCapabilities(tools, executeToolFn),
  policy: { limits: { maxCalls: 50 } },
});

const middleware = createCodeExecutionMiddleware({ sandbox, tools, executeToolFn });
```

Note: andbox's own `createSandbox()` returns a `Promise<Sandbox>`, not a
`Sandbox` -- always `await` it (or pass the bare factory as the
`createSandbox` option above and let this middleware await it for you).

## Using with an aimatey Bridge

`createCodeExecutionMiddleware()` returns a plain `{ after(response) }`
object that reads/writes `response.content` directly -- it is **not**
itself an aimatey-core `bridge.use()` middleware function. `bridge.use()`
expects `(context, next) => Promise<IRChatResponse>`, `context` has no
response field (only `.request`/`.backend`/`.state`/etc.), and the
response text produced by the rest of the chain lives at
`response.message.content` (a `string`, or an array of content blocks
where text blocks are `{ type: 'text', text }`) -- returned by `await
next()`, not read off `context`.

`toBridgeMiddleware()` bridges the two shapes:

```js
import { createCodeExecutionMiddleware, toBridgeMiddleware } from '@johnhenry/aimatey-middleware-andbox';

const middleware = createCodeExecutionMiddleware({ createSandbox, tools, executeToolFn });
bridge.use(toBridgeMiddleware(middleware), { name: 'andbox' });
```

The function it returns awaits `next()`, runs the reply text through
`middleware.after()`, and -- when a code block ran -- returns the response
with the reply text replaced by the prose (code blocks removed), a blank
line, and the result summary (`_cleanText` + `_resultSummary`), so the
caller sees what the code printed instead of the code. A reply with no
executable block is returned unchanged. With block content, the text blocks
are joined with a newline to find the code, then replaced by one text block;
blocks of other types are kept.

Two options change what happens with the results:

```js
bridge.use(toBridgeMiddleware(middleware, {
  // build the reply text yourself
  formatContent: (result) => `[tool results]\n${result._resultSummary}`,
  // read _codeResults / _toolCalls / _cleanText / _resultSummary
  onResult: (result, context) => { log(result._codeResults); },
}), { name: 'andbox' });
```

It covers the non-streaming chain (`bridge.use()`) only; a streamed reply is
not intercepted. `createCodeExecutionMiddleware()` itself stays free of any
dependency on aimatey-core's `context`/`IRChatResponse` shapes (per the
[Family](#family) section below).

## API

### `createCodeExecutionMiddleware(options)`

Creates an aimatey middleware object with an `after` hook.

**Options:**

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `createSandbox` | `(opts) => Sandbox \| Promise<Sandbox>` | one of `createSandbox`/`sandbox` required | andbox's `createSandbox` factory. The middleware creates (and caches) the sandbox itself, with capabilities wired from `tools`/`executeToolFn`. |
| `sandbox` | `Sandbox` | one of `createSandbox`/`sandbox` required | A pre-built andbox sandbox instance. Must already have been created with `capabilities: toolsToCapabilities(tools, executeToolFn)` -- capabilities cannot be added after creation. |
| `sandboxOptions` | `object` | `{}` | Extra options merged into `createSandbox()` when using the `createSandbox` factory (e.g. `importMap`, `policy`, `onConsole`). Any `capabilities` here are merged with (and can override) the tool-derived ones. |
| `tools` | `Array<{name, description?, parameters?}>` | *required* | Tool definitions |
| `executeToolFn` | `(name, params, { signal }) => Promise<any>` | *required* | Function to execute tools. `params` is the single argument the code passed. `signal` is andbox's per-call `AbortSignal`: it aborts when the sandbox Worker is terminated while the call is in flight (a timeout, or the sandbox being disposed). |
| `maxResultLength` | `number` | `4096` | Max characters per result |
| `codeLanguages` | `string[]` | `['js','javascript','tool_code','python','py','']` | Languages to execute |
| `timeoutMs` | `number` | `30000` | Execution timeout in ms |
| `sandboxScope` | `'conversation' \| 'turn'` | `'conversation'` | How long a factory-created sandbox lives. `'conversation'`: created on first use and cached, so andbox's per-sandbox limits accumulate across turns (see below). `'turn'`: a fresh sandbox per `after()` call that has code to run, disposed afterwards, so limits apply per turn. `'turn'` needs the `createSandbox` factory, not a pre-built `sandbox`. |

The returned object also has `resetSandbox()`: it disposes the cached sandbox so the next `after()` call builds a fresh one. It is a no-op before the first use and under `sandboxScope: 'turn'`, and it rejects for a pre-built `sandbox` (the middleware cannot recreate one it was handed).

#### Limits are per sandbox, and the sandbox is cached

With the `createSandbox` factory the middleware creates one sandbox on first use and reuses it for the life of the middleware. andbox's limits are counters on that sandbox, so `policy.limits.maxCalls` (and the other `policy.limits` fields) is **conversation-wide, not per code block or per turn**: after the Nth host call, every later block fails with `Global call limit exceeded (N)`. Pick the scope that matches the budget you mean:

```js
// "at most 20 host calls per turn"
createCodeExecutionMiddleware({
  createSandbox, tools, executeToolFn,
  sandboxScope: 'turn',
  sandboxOptions: { policy: { limits: { maxCalls: 20 } } },
});

// "at most 50 host calls per conversation", with a manual reset after an error
const mw = createCodeExecutionMiddleware({
  createSandbox, tools, executeToolFn,
  sandboxOptions: { policy: { limits: { maxCalls: 50 } } },
});
await mw.resetSandbox(); // next turn starts with fresh counters
```

The cost of `'turn'` is a sandbox (a Worker in andbox) created and torn down per turn, and no module or global state carried between turns. A pre-built `sandbox` is never recreated by the middleware, so its limits accumulate for as long as you keep using it.

The middleware attaches the following properties to the response:

- `_codeResults` -- Array of `{code, output, error?}` for each executed
  block. `output` holds captured `console`/`print()` output; if the block
  threw, `error` is set *and* `output` still holds whatever the block
  printed before the throw, so partial output isn't lost. `error` is also
  set when a tool call the block started but never awaited failed (see
  below).
- `_toolCalls` -- Synthetic tool call entries
- `_cleanText` -- Response text with code blocks stripped
- `_resultSummary` -- Formatted summary string

#### How code calls tools

Each tool is a function in the block's scope that takes **one argument**,
the params object, and returns a promise: `await save_file({ path, content })`.

- **Extra arguments are dropped, and Python keyword arguments are not
  adapted.** `save_file("a.txt", "hi")` calls the tool with `"a.txt"` as its
  params; `save_file(path="a.txt", content="hi")` is two JavaScript
  assignments, and the tool again gets only `"a.txt"`. Tell the model to pass
  a single object.
- **Tool calls are not auto-awaited** (only `print()` and `browser_*()`
  are). `const r = fetch_data({ url }); print(r.ok)` prints `undefined`,
  because `r` is a promise. Tell the model to `await` tool calls.
- **A tool call the block never awaited still counts.** After a block
  finishes, the middleware waits for the tool calls it started and did not
  await, `.then()`, `.catch()` or hand to `print()`/`Promise.all()`; if one
  of them failed, the block is reported with that `error` (its `output` is
  kept). A failure the block handled itself (`try`/`catch`, `.catch()`) is
  not reported.
- **A tool whose name is not a JavaScript identifier is called by an
  alias.** Characters an identifier cannot hold become `_` (`get-weather` →
  `get_weather(...)`, `fs.read` → `fs_read(...)`), and a reserved word or a
  name starting with a digit gets a leading `_` (`delete` → `_delete(...)`).
  If the alias is already another tool's function name, the tool has no
  function. Every tool is also reachable by its real name through
  `host.call('get-weather', params)`. Describe the tool to the model by the
  name it has to write.

### `toBridgeMiddleware(middleware, options?)`

Wrap the object returned by `createCodeExecutionMiddleware()` as an
aimatey-core `bridge.use()` middleware function. Options: `formatContent(result)`
and `onResult(result, context)`. See [Using with an aimatey Bridge](#using-with-an-aimatey-bridge).

### `extractCodeBlocks(text)`

Extract fenced code blocks from text. Returns `Array<{lang, code}>`.

Fences are read the way CommonMark reads them: three or more backticks or
tildes at the start of a line (indented by up to three spaces, or after list
markers), closed on a later line by only a fence of the same character, at
least as long. `lang` is the first word of the opening fence's info string,
lower-cased (`js` for ```` ```js title="a" ````, `c++` for ```` ```c++ ````,
`''` for a bare fence).

Because these blocks are executed, a block is left out when the text is not
clear about where it begins or ends:

- it is never closed, or its list item ends before it is closed;
- it is in a block quote;
- one of its lines begins or ends with a fence as long as its own (put a
  longer fence around code that contains fences);
- it follows an HTML line such as `<br>` or `<details>` without a blank line
  between, or it is indented by four or more spaces beyond the text around it;
- it is a bare fence, and an earlier fence of the same character opened no
  block, for example because it follows other text on its line. The closing
  line of that fence is a bare fence too, and what follows it is not code.
  The next block after such a fence can be left out too, even if it names a
  language.

### `stripCodeBlocks(text)`

Remove all fenced code blocks from text.

### `adaptPythonisms(code)`

Convert Python patterns to JavaScript equivalents: `True`/`False`/`None`;
f-strings, including multiple placeholders per string and dotted/indexed
placeholders (`f"{o.city}"`, `f"{items[0]}"`); full-line `#` comments; and
simple `for x in y:` loops (rewritten to `for (const x of y) { ... }`,
brace-closed by indentation, including nested loops). Rewriting is per
string literal: a real backtick template literal (with or without its own
`${...}`) is left untouched even when an f-string in the same block is
rewritten, and so are the contents of ordinary `"..."`/`'...'` strings
(`"None of the above"` keeps its `None`).

Only expression-level and these specific statement-level Python-isms are
handled -- other Python control flow (`if`/`elif`/`else`, `while`, `def`,
list comprehensions, etc.) is **not** adapted and will raise a
`SyntaxError` in the sandbox if the model emits it. Prefer prompting the
model to emit valid JavaScript for anything beyond simple f-strings,
comments, and flat/nested `for...in` loops.

### `autoAwait(code, asyncFnPatterns?)`

Insert `await` before common async calls (`print()`, `browser_*()`, and custom patterns).
Only calls are touched: a match in a string or a comment, a method call
(`obj.print()`) and a declaration (`function print() {}`) are left alone.
The middleware calls it with no custom patterns, so declared tools are not
auto-awaited.

### `toolsToCapabilities(tools, executeToolFn)`

Convert tool definitions to an object of callable async functions. Each
calls `executeToolFn(name, params, { signal })`, where `signal` is the
`this.signal` andbox runs the capability with.

### `toolsToPreamble(tools)`

Generate JavaScript code that declares function stubs for each tool (under
an alias when the name is not an identifier, see
[How code calls tools](#how-code-calls-tools)), a `print()` helper, and
`__tools`, whose `settle()` waits for tool calls the code never awaited and
throws if one failed.

### `formatResults(results, maxResultLength?)`

Format execution results as a summary string.

### `resultsToToolCalls(results)`

Convert results to synthetic tool call entries.

## Security model

This middleware routes LLM-authored code through andbox's Worker sandbox and
gates which host functions (`tools`) that code can call via `host.call()`.
**That capability gate is not a security boundary against adversarial LLM
output.** Read this before executing model-authored code you don't fully
trust.

**What this middleware guarantees:**

- **`executeToolFn` is correctly wired into the sandbox's capabilities.**
  `createCodeExecutionMiddleware()` converts `tools`/`executeToolFn` into
  andbox `capabilities` via `toolsToCapabilities()` -- either by building the
  sandbox itself (the `createSandbox` factory option) or by requiring a
  pre-built `sandbox` that was already created with those capabilities. There
  is no code path where `host.call('toolName', ...)` silently fails to reach
  a real tool function once the middleware is configured correctly.
- **Only the tools you declare are callable via `host.call()`.** LLM-authored
  code sees exactly the capability names derived from your `tools` array --
  nothing you didn't list is added implicitly by this middleware.
- **`maxResultLength` and `timeoutMs` bound what comes back and how long
  execution can run**, inherited from andbox's own timeout/hard-kill
  semantics (see andbox's [Security model](https://github.com/johnhenry/andbox#security-model)).

**What is still yours:**

- **The tool-capability gate is not a boundary against code that is
  deliberately trying to escape it.** andbox's own README documents
  confirmed ways sandboxed code can act outside what `capabilities` appears
  to allow -- see andbox's
  [Security model](https://github.com/johnhenry/andbox#security-model)
  section for the full, current list, in short: a Worker is not a
  security boundary. andbox 0.1.0 removes the ambient network APIs (`fetch`,
  `WebSocket`, `Worker`, `importScripts`, ...) from the worker's global scope.
  Remote `sandboxImport()` URLs depend on the andbox version: 0.1.0 refuses
  them unless the host is in `sandboxOptions.allowedImportHosts`; 0.1.1 and
  later **allow them from any host unless you pass `allowedImportHosts`**
  (then only the listed hosts, and `[]` denies all). Set it explicitly. Either
  way this is hardening, not
  containment: the platform `import()` operator, timing channels and (under
  Node) `process`/`require` stay reachable. This
  middleware inherits every item on that list -- it does not add its own
  isolation layer on top of andbox's.
- **A timeout stops message delivery to a killed Worker, not an in-flight
  host-side effect a capability call already triggered.** If `executeToolFn`
  has a real side effect (a write, an API call) in flight when `timeoutMs`
  fires, that side effect still completes on the host even though the
  Worker is killed, unless `executeToolFn` stops it: the middleware passes
  andbox's per-call `AbortSignal` as `executeToolFn(name, params, { signal })`,
  and it aborts when the Worker is terminated. Cancellation is cooperative --
  a tool that ignores `signal` runs to completion. Design `executeToolFn`
  implementations with real side effects to be idempotent and/or cancellable.
- **Which text runs is decided by the fences, not by this package.** Every
  fenced block whose language is in `codeLanguages` is executed, and the
  default list includes the bare fence (`''`). Text outside a block, and a
  block in a language you did not list, is never executed; narrow
  `codeLanguages` if the model's replies quote code that should not run.
- **You still need OS-level isolation for adversarial input.** Wiring
  `executeToolFn` into the sandbox (as this package now does correctly)
  lets you *organize* which tools well-behaved LLM-generated code can call,
  and gives you andbox's timeouts/rate limits for code you already trust.
  It does **not** contain code that is deliberately trying to escape. If
  you're executing output from an untrusted or adversarial model, pair this
  middleware with OS-level isolation (a separate process/container with its
  own network and filesystem restrictions) in addition to andbox's Worker
  boundary -- do not rely on the tool-capability gate alone.

## Family

This package isn't a standalone tool -- it's the connector between two
sibling packages: an [aimatey](https://github.com/johnhenry/aimatey) bridge
middleware on one side, and the [andbox](https://github.com/johnhenry/andbox)
sandbox on the other.

- **[`@johnhenry/aimatey`](https://github.com/johnhenry/aimatey)** -- this
  package ships an aimatey middleware object (an `after` hook returned by
  `createCodeExecutionMiddleware()`) and `toBridgeMiddleware()`, which turns
  it into the function `bridge.use()` takes.
  It depends on aimatey's middleware interface shape, **not** on any
  specific backend or frontend adapter -- any aimatey `Bridge` can use it.
- **[`@johnhenry/andbox`](https://github.com/johnhenry/andbox)** -- the
  actual code execution happens here. This package is a peer dependency
  consumer of andbox (`@johnhenry/andbox >=0.1.0`): it calls andbox's `createSandbox()`
  factory (or accepts a pre-built sandbox) and uses `toolsToCapabilities()`
  to translate `tools`/`executeToolFn` into andbox `capabilities`. Every
  guarantee and gap in andbox's own [Security model](https://github.com/johnhenry/andbox#security-model)
  applies here unchanged -- see this README's own [Security model](#security-model)
  for how the two relate.

## License

MIT
