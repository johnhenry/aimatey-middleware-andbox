import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractCodeBlocks, stripCodeBlocks, adaptPythonisms, autoAwait, createCodeExecutionMiddleware, toBridgeMiddleware } from '../src/index.mjs';
import { toolsToCapabilities, toolsToPreamble } from '../src/tool-injector.mjs';
import { formatResults, resultsToToolCalls } from '../src/result-formatter.mjs';

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

/**
 * A minimal fake of andbox's Worker sandbox, faithful to the real
 * constraint that matters here: capabilities are only ever supplied at
 * `createSandbox({ capabilities })` time, and `host.call(name, ...)` inside
 * evaluated code can only reach whatever was captured at that point.
 */
function makeFakeAndbox() {
  const created = [];
  async function createSandbox(opts = {}) {
    const capabilities = opts.capabilities || {};
    created.push(opts);
    return {
      async evaluate(code, evalOpts = {}) {
        const host = {
          call: async (name, params) => {
            const fn = capabilities[name];
            if (!fn) throw new Error(`Unknown capability: ${name}`);
            return fn(params);
          },
        };
        const log = (...args) => evalOpts.onConsole?.('log', ...args.map(String));
        const fn = new AsyncFunction('host', 'console', `"use strict";\n${code}`);
        return fn(host, { log });
      },
      dispose: async () => {},
    };
  }
  return { createSandbox, created };
}

describe('adaptPythonisms', () => {
  it('converts True/False/None', () => {
    assert.equal(adaptPythonisms('x = True'), 'x = true');
    assert.equal(adaptPythonisms('y = False'), 'y = false');
    assert.equal(adaptPythonisms('z = None'), 'z = null');
  });

  it('converts f-strings to template literals', () => {
    assert.equal(adaptPythonisms('f"hello {name}"'), '`hello ${name}`');
  });

  // #7 (1): only the first {name} in an f-string was being rewritten.
  it('rewrites every {name} placeholder in an f-string, not just the first', () => {
    assert.equal(adaptPythonisms('f"{a} and {b}"'), '`${a} and ${b}`');
    assert.equal(adaptPythonisms('f"{a}-{b}-{c}"'), '`${a}-${b}-${c}`');
  });

  // #7 (2): dotted/indexed names inside {...} were never rewritten at all.
  it('rewrites dotted and indexed placeholders like {o.city} and {items[0]}', () => {
    assert.equal(adaptPythonisms('f"{o.city}"'), '`${o.city}`');
    assert.equal(adaptPythonisms('f"{items[0]}"'), '`${items[0]}`');
    assert.equal(adaptPythonisms('f"{o.items[0].name}"'), '`${o.items[0].name}`');
  });

  // #7 (3): a block that already contains a real ${x} template literal was
  // getting double-dollared into $${x}, printing a stray "$".
  it('leaves a block that already contains ${...} untouched instead of double-dollaring it', () => {
    const code = 'const x = 1;\nconsole.log(`value: ${x}`);';
    assert.equal(adaptPythonisms(code), code);
    assert.ok(!adaptPythonisms(code).includes('$${'));
  });

  // #10: the #7 (3) fix worked by bailing out of the *entire block* as
  // soon as it saw a pre-existing `${`, to avoid double-dollaring a real
  // template literal. That's too coarse -- a block that legitimately mixes
  // a real JS template literal with a Python f-string got the f-string
  // left unrewritten too, so the sandbox threw a SyntaxError instead of
  // the previous silently-wrong output. Detection/rewriting now happens
  // per string literal: the template literal is untouched, and the
  // f-string elsewhere in the same block is still rewritten.
  it('rewrites an f-string while leaving a real template literal elsewhere in the same block untouched (#10)', () => {
    const code = 'const label = `${city}`;\nprint(f"{label} is {temp} degrees")';
    const adapted = adaptPythonisms(code);
    assert.ok(
      adapted.includes('const label = `${city}`;'),
      'the real template literal must be left byte-for-byte untouched'
    );
    assert.ok(
      adapted.includes('print(`${label} is ${temp} degrees`)'),
      'the f-string must still be rewritten to a template literal with its placeholders substituted'
    );
    assert.ok(!adapted.includes('$${'), 'must not double-dollar the real template literal');
  });

  // #10 negative control: a minimal reimplementation of the pre-fix
  // "bail on the whole block if it contains ${" strategy, to demonstrate
  // it actually produces the bug described in the issue on this exact
  // input -- and that the real (fixed) adaptPythonisms does not.
  it('demonstrates the pre-fix "skip entire block" strategy left the f-string unrewritten (negative control)', () => {
    const code = 'const label = `${city}`;\nprint(f"{label} is {temp} degrees")';

    function preFixAdaptPythonisms(input) {
      if (input.includes('${')) return input; // the old, too-coarse bail-out
      return input; // (rest of the transform is irrelevant once bailed)
    }

    const preFixResult = preFixAdaptPythonisms(code);
    // Pre-fix: the whole block is skipped, so the f-string is left as
    // invalid JS -- `print(f"...")` is a SyntaxError in the sandbox
    // (`f` is not a valid identifier immediately followed by a string).
    assert.equal(preFixResult, code);
    assert.ok(
      preFixResult.includes('f"{label} is {temp} degrees"'),
      'pre-fix behavior leaves the f-string unrewritten'
    );
    assert.throws(
      () => new Function(preFixResult),
      SyntaxError,
      'pre-fix output is not valid JS'
    );

    // Post-fix: the real adaptPythonisms rewrites the f-string in place
    // and produces valid JS, while leaving the template literal alone.
    const fixedResult = adaptPythonisms(code);
    assert.doesNotThrow(() => new Function(fixedResult));
    assert.ok(fixedResult.includes('const label = `${city}`;'));
    assert.ok(fixedResult.includes('print(`${label} is ${temp} degrees`)'));
  });

  // The f-string pattern had no left boundary and True/False/None were
  // replaced everywhere, so ordinary string literals were rewritten.
  it('leaves ordinary string literals untouched', () => {
    for (const code of [
      'x = ["elf", "b", "c"]',
      'print("if", "x")',
      "print('half', 'done')",
      'print("None of the above is True")',
      "label = 'False alarm'",
      'const s = `True or None`;',
    ]) {
      assert.equal(adaptPythonisms(code), code);
    }
  });

  it('still adapts True/False/None and f-strings next to ordinary strings', () => {
    assert.equal(
      adaptPythonisms('ok = True\nprint("None left", f"{n} of {total}", None)'),
      'ok = true\nprint("None left", `${n} of ${total}`, null)'
    );
    assert.equal(adaptPythonisms("x = f'it\\'s {a}'"), 'x = `it\\\'s ${a}`');
    // `f` at the end of an identifier is not an f-string prefix.
    assert.equal(adaptPythonisms('print(elf"x")'), 'print(elf"x")');
  });

  it('is not thrown off by an apostrophe in a comment', () => {
    assert.equal(adaptPythonisms("# don't stop\nx = True"), "// don't stop\nx = true");
  });

  // #7 (4): `#` comments and `for x in y:` loops were left as Python
  // syntax, causing a SyntaxError in the sandbox.
  it('converts full-line `#` comments to `//`', () => {
    assert.equal(adaptPythonisms('# a comment\nx = 1'), '// a comment\nx = 1');
  });

  it('converts simple `for x in y:` loops to JS for-of loops with braces', () => {
    const python = 'for x in items:\n    print(x)\nprint("done")';
    const js = adaptPythonisms(python);
    assert.equal(
      js,
      'for (const x of items) {\n    print(x)\n}\nprint("done")'
    );
  });

  it('closes nested `for x in y:` loops at the right indentation', () => {
    const python = 'for x in a:\n  for y in b:\n    print(x, y)\n  print(x)\nprint("end")';
    const js = adaptPythonisms(python);
    assert.equal(
      js,
      'for (const x of a) {\n  for (const y of b) {\n    print(x, y)\n  }\n  print(x)\n}\nprint("end")'
    );
  });
});

describe('autoAwait', () => {
  it('adds await before print()', () => {
    const result = autoAwait('print("hi")');
    assert.ok(result.includes('await print'));
  });

  it('does not double-await', () => {
    const result = autoAwait('await print("hi")');
    assert.ok(!result.includes('await await'));
  });

  it('adds await before browser_ calls', () => {
    const result = autoAwait('browser_fetch({url: "x"})');
    assert.ok(result.includes('await browser_fetch'));
  });

  it('leaves method calls, declarations, comments and strings alone', () => {
    for (const code of [
      'obj.print(1)',
      'obj?.print(1)',
      'function print(x){}',
      'async function* fetch_data(x){}',
      '// my print() note',
      '/* print() and fetch_data() */',
      'const s = "print(1)";',
    ]) {
      assert.equal(autoAwait(code, ['fetch_data']), code);
    }
  });

  it('still awaits real calls next to them', () => {
    assert.equal(
      autoAwait('// print() below\nprint("a"); x = [...print("b")];\nconst r = fetch_data({});', ['fetch_data']),
      '// print() below\nawait print("a"); x = [...await print("b")];\nconst r = await fetch_data({});'
    );
  });
});

describe('toolsToCapabilities', () => {
  it('creates callable capabilities from tools', async () => {
    const tools = [{ name: 'add', description: 'Add numbers' }];
    const executeFn = async (name, params) => params.a + params.b;
    const caps = toolsToCapabilities(tools, executeFn);
    assert.equal(typeof caps.add, 'function');
    assert.equal(await caps.add({ a: 2, b: 3 }), 5);
  });

  // #19: andbox calls a capability with `this.signal`.
  it('passes the capability call\'s this.signal to executeToolFn as options.signal', async () => {
    const seen = [];
    const caps = toolsToCapabilities([{ name: 'slow' }, { name: 'signal' }], async (name, params, options) => {
      seen.push([name, params, options]);
    });
    const controller = new AbortController();
    await caps.slow.call({ signal: controller.signal }, { a: 1 });
    await caps.slow({ a: 2 }); // `this` is the capabilities object: no AbortSignal there
    assert.deepEqual(seen[0], ['slow', { a: 1 }, { signal: controller.signal }]);
    assert.equal(seen[0][2].signal, controller.signal);
    assert.deepEqual(seen[1], ['slow', { a: 2 }, { signal: undefined }]);
  });
});

describe('toolsToPreamble', () => {
  it('generates function stubs', () => {
    const tools = [{ name: 'fetch_data' }, { name: 'save_file' }];
    const preamble = toolsToPreamble(tools);
    assert.ok(preamble.includes('function fetch_data('));
    assert.ok(preamble.includes('function save_file('));
    assert.ok(preamble.includes('async function print'));
  });

  // A name that is not a JS identifier used to be written into the preamble
  // as-is, a SyntaxError that failed every block.
  it('gives a tool whose name is not an identifier an identifier-safe alias', () => {
    const preamble = toolsToPreamble([
      { name: 'get-weather' }, { name: 'fs.read' }, { name: 'delete' }, { name: '2fa' }, { name: "it's" },
    ]);
    assert.doesNotThrow(() => new AsyncFunction('host', preamble));
    assert.ok(preamble.includes('function get_weather(params) { return __tools.call("get-weather", params); }'));
    assert.ok(preamble.includes('function fs_read(params) { return __tools.call("fs.read", params); }'));
    assert.ok(preamble.includes('function _delete(params) { return __tools.call("delete", params); }'));
    assert.ok(preamble.includes('function _2fa(params) { return __tools.call("2fa", params); }'));
    assert.ok(preamble.includes('function it_s(params) { return __tools.call("it\'s", params); }'));
  });

  it('keeps a real identifier name when an alias would collide with it', () => {
    const preamble = toolsToPreamble([{ name: 'get-weather' }, { name: 'get_weather' }, { name: 'café' }]);
    assert.doesNotThrow(() => new AsyncFunction('host', preamble));
    assert.ok(preamble.includes('function get_weather(params) { return __tools.call("get_weather", params); }'));
    assert.ok(!preamble.includes('"get-weather"'));
    assert.ok(preamble.includes('function café(params)'));
  });
});

describe('formatResults', () => {
  it('formats successful results', () => {
    const results = [{ code: '1+1', output: '2' }];
    const formatted = formatResults(results);
    assert.ok(formatted.includes('Result: 2'));
  });

  it('formats errors', () => {
    const results = [{ code: 'bad()', output: '', error: 'ReferenceError' }];
    const formatted = formatResults(results);
    assert.ok(formatted.includes('error'));
    assert.ok(formatted.includes('ReferenceError'));
  });

  // #8 (2): console output printed before a throw was being discarded from
  // the formatted summary along with the raw result.
  it('keeps partial output alongside the error message', () => {
    const results = [{ code: 'print("step 1"); bad()', output: 'step 1', error: 'ReferenceError: bad is not defined' }];
    const formatted = formatResults(results);
    assert.ok(formatted.includes('step 1'));
    assert.ok(formatted.includes('ReferenceError: bad is not defined'));
  });

  it('labels multiple blocks', () => {
    const results = [
      { code: 'a()', output: '1' },
      { code: 'b()', output: '2' },
    ];
    const formatted = formatResults(results);
    assert.ok(formatted.includes('Block 1'));
    assert.ok(formatted.includes('Block 2'));
  });

  it('truncates long results', () => {
    const longOutput = 'x'.repeat(5000);
    const results = [{ code: 'x', output: longOutput }];
    const formatted = formatResults(results, 100);
    assert.ok(formatted.length < longOutput.length);
    assert.ok(formatted.includes('truncated'));
  });
});

describe('resultsToToolCalls', () => {
  it('creates tool call entries', () => {
    const results = [{ code: '1+1', output: '2' }];
    const calls = resultsToToolCalls(results);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, '_code_exec');
    assert.ok(calls[0]._result.success);
    assert.equal(calls[0]._result.output, '2');
  });

  // #8 (2): the synthetic tool call's _result used to hardcode output: ''
  // on error, throwing away whatever the block printed before it threw.
  it('carries partial output through on error', () => {
    const results = [{ code: 'print("partial"); bad()', output: 'partial', error: 'ReferenceError' }];
    const calls = resultsToToolCalls(results);
    assert.equal(calls[0]._result.success, false);
    assert.equal(calls[0]._result.output, 'partial');
    assert.equal(calls[0]._result.error, 'ReferenceError');
  });
});

describe('createCodeExecutionMiddleware', () => {
  it('wires executeToolFn into the sandbox so host.call() reaches the real tool function', async () => {
    const { createSandbox, created } = makeFakeAndbox();
    const calls = [];
    const executeToolFn = async (name, params) => {
      calls.push({ name, params });
      return { sum: params.a + params.b };
    };

    const middleware = createCodeExecutionMiddleware({
      createSandbox,
      tools: [{ name: 'add', description: 'Add two numbers' }],
      executeToolFn,
    });

    const response = {
      content: [
        'Let me add those numbers:',
        '```js',
        'const r = await add({ a: 2, b: 3 });',
        'print(r.sum);',
        '```',
      ].join('\n'),
    };

    const result = await middleware.after(response);

    // The real tool function was actually invoked with the right args --
    // this is the core behavior that was previously broken ("Unknown capability").
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { name: 'add', params: { a: 2, b: 3 } });

    assert.equal(result._codeResults.length, 1);
    assert.equal(result._codeResults[0].error, undefined);
    assert.ok(result._codeResults[0].output.includes('5'));

    // The sandbox was created with a capabilities map derived from tools/executeToolFn.
    assert.equal(created.length, 1);
    assert.equal(typeof created[0].capabilities.add, 'function');
  });

  it('rejects unknown tool calls with "Unknown capability" instead of silently succeeding', async () => {
    const { createSandbox } = makeFakeAndbox();
    const executeToolFn = async () => ({ ok: true });

    const middleware = createCodeExecutionMiddleware({
      createSandbox,
      tools: [{ name: 'known_tool' }],
      executeToolFn,
    });

    const response = {
      content: '```js\nawait host.call("not_a_real_tool", {});\n```',
    };

    const result = await middleware.after(response);
    assert.equal(result._codeResults[0].error, 'Unknown capability: not_a_real_tool');
  });

  // #7: end-to-end proof that a python-tagged block with a multi-placeholder,
  // dotted-name f-string actually adapts and runs cleanly in the sandbox,
  // rather than just checking adaptPythonisms() in isolation.
  it('adapts a python-tagged f-string with multiple dotted placeholders and runs it', async () => {
    const { createSandbox } = makeFakeAndbox();
    const middleware = createCodeExecutionMiddleware({
      createSandbox,
      tools: [],
      executeToolFn: async () => ({}),
    });

    const response = {
      content: [
        '```python',
        'const o = {"city": "Boston"}',
        'const name = "Ada"',
        'print(f"{name} lives in {o.city}")',
        '```',
      ].join('\n'),
    };

    const result = await middleware.after(response);

    assert.equal(result._codeResults[0].error, undefined);
    assert.ok(result._codeResults[0].output.includes('Ada lives in Boston'));
  });

  // #10: end-to-end proof that a block mixing a real JS template literal
  // with a Python f-string adapts and runs cleanly -- the template literal
  // is left untouched and the f-string is still rewritten, rather than the
  // whole block being skipped (which previously threw a SyntaxError in the
  // sandbox instead of just printing wrong output).
  it('adapts a python-tagged block mixing a real template literal with an f-string and runs it', async () => {
    const { createSandbox } = makeFakeAndbox();
    const middleware = createCodeExecutionMiddleware({
      createSandbox,
      tools: [],
      executeToolFn: async () => ({}),
    });

    const response = {
      content: [
        '```python',
        'const city = "Boston"',
        'const temp = 72',
        'const label = `${city}`;',
        'print(f"{label} is {temp} degrees")',
        '```',
      ].join('\n'),
    };

    const result = await middleware.after(response);

    assert.equal(result._codeResults[0].error, undefined);
    assert.ok(result._codeResults[0].output.includes('Boston is 72 degrees'));
  });

  it('reuses a pre-built sandbox instance as-is when `sandbox` is passed directly', async () => {
    const calls = [];
    const executeToolFn = async (name, params) => { calls.push(params); return 'ok'; };
    const capabilities = toolsToCapabilities([{ name: 'ping' }], executeToolFn);

    const { createSandbox } = makeFakeAndbox();
    const sandbox = await createSandbox({ capabilities });

    const middleware = createCodeExecutionMiddleware({
      sandbox,
      tools: [{ name: 'ping' }],
      executeToolFn,
    });

    const response = { content: '```js\nawait ping({ hello: "world" });\n```' };
    await middleware.after(response);

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { hello: 'world' });
  });

  // #8 (2): a block that printed output before throwing used to lose that
  // output entirely -- `_codeResults[0].output` came back as ''.
  it('keeps console output captured before a block throws', async () => {
    const { createSandbox } = makeFakeAndbox();
    const middleware = createCodeExecutionMiddleware({
      createSandbox,
      tools: [],
      executeToolFn: async () => ({}),
    });

    const response = {
      content: '```js\nprint("before the throw");\nthrow new Error("boom");\n```',
    };

    const result = await middleware.after(response);

    assert.equal(result._codeResults.length, 1);
    assert.equal(result._codeResults[0].error, 'boom');
    assert.ok(result._codeResults[0].output.includes('before the throw'));
    assert.ok(result._resultSummary.includes('before the throw'));
    assert.ok(result._resultSummary.includes('boom'));
  });

  it('runs a block when a tool name is not a JS identifier, under its alias', async () => {
    const { createSandbox } = makeFakeAndbox();
    const calls = [];
    const middleware = createCodeExecutionMiddleware({
      createSandbox,
      tools: [{ name: 'get-weather' }],
      executeToolFn: async (name, params) => { calls.push([name, params]); return 'sunny'; },
    });
    const response = await middleware.after({ content: '```js\nprint(await get_weather({ city: "Oslo" }));\n```' });
    assert.equal(response._codeResults[0].error, undefined);
    assert.equal(response._codeResults[0].output, 'sunny');
    assert.deepEqual(calls, [['get-weather', { city: 'Oslo' }]]);
  });

  it('reports a failed tool call the block never awaited, keeping its output', async () => {
    const { createSandbox } = makeFakeAndbox();
    const middleware = createCodeExecutionMiddleware({
      createSandbox,
      tools: [{ name: 'del' }],
      executeToolFn: async () => { throw new Error('permission denied'); },
    });
    const response = await middleware.after({ content: '```js\ndel({ id: 1 }); print("deleted")\n```' });
    assert.equal(response._codeResults[0].output, 'deleted');
    assert.equal(response._codeResults[0].error, 'permission denied');
    assert.equal(response._toolCalls[0]._result.success, false);
  });

  it('does not report a tool failure the block handled itself', async () => {
    const { createSandbox } = makeFakeAndbox();
    const middleware = createCodeExecutionMiddleware({
      createSandbox,
      tools: [{ name: 'del' }],
      executeToolFn: async () => { throw new Error('permission denied'); },
    });
    const code = [
      'try { await del({ id: 1 }); } catch (e) { print("caught", e.message); }',
      'await del({ id: 2 }).catch(e => console.log("handled " + e.message));',
      'const all = await Promise.allSettled([del({ id: 3 })]);',
      'print(all[0].status);',
      'return "done";',
    ].join('\n');
    const response = await middleware.after({ content: '```js\n' + code + '\n```' });
    assert.equal(response._codeResults[0].error, undefined);
    assert.equal(response._codeResults[0].output, 'caught permission denied\nhandled permission denied\nrejected');
  });

  it('waits for an un-awaited tool call that succeeds, and keeps the return value', async () => {
    const { createSandbox } = makeFakeAndbox();
    const done = [];
    const middleware = createCodeExecutionMiddleware({
      createSandbox,
      tools: [{ name: 'save' }],
      executeToolFn: async (_name, params) => {
        await new Promise(resolve => setTimeout(resolve, 20));
        done.push(params.id);
        return 'ok';
      },
    });
    const response = await middleware.after({ content: '```js\nsave({ id: 1 });\nreturn 42;\n```' });
    assert.equal(response._codeResults[0].error, undefined);
    assert.equal(response._codeResults[0].output, '42');
    assert.deepEqual(done, [1]);
  });

  // A rejected creation promise used to stay cached, so every later turn
  // failed with the first turn's error.
  it('retries sandbox creation on the next turn after it failed once', async () => {
    const { createSandbox } = makeFakeAndbox();
    let attempts = 0;
    const middleware = createCodeExecutionMiddleware({
      createSandbox: async (opts) => {
        if (attempts++ === 0) throw new Error('boom once');
        return createSandbox(opts);
      },
      tools: [],
      executeToolFn: async () => {},
    });
    await assert.rejects(middleware.after({ content: '```js\nprint(1)\n```' }), /boom once/);
    const response = await middleware.after({ content: '```js\nprint(2)\n```' });
    assert.equal(response._codeResults[0].output, '2');
    assert.equal(attempts, 2);
  });

  it('throws a clear error when neither sandbox nor createSandbox is provided', () => {
    assert.throws(
      () => createCodeExecutionMiddleware({ tools: [], executeToolFn: async () => {} }),
      /requires either a pre-built `sandbox`|createSandbox/
    );
  });
});

describe('toBridgeMiddleware', () => {
  // The shape aimatey-core hands a `bridge.use()` middleware: `next()`
  // resolves to an IRChatResponse whose text is at `message.content`.
  const irResponse = (content) => ({
    message: { role: 'assistant', content },
    finishReason: 'stop',
    metadata: { requestId: 'r1', timestamp: 0 },
  });
  function makeBridged(options) {
    const { createSandbox } = makeFakeAndbox();
    const middleware = createCodeExecutionMiddleware({
      createSandbox,
      tools: [{ name: 'add' }],
      executeToolFn: async (_name, params) => params.a + params.b,
    });
    return toBridgeMiddleware(middleware, options);
  }
  const reply = 'Let me add them.\n```js\nprint(await add({ a: 2, b: 3 }));\n```\nThat is all.';

  it('returns the prose plus the result summary, not the original code', async () => {
    const bridged = makeBridged();
    const original = irResponse(reply);
    const out = await bridged({ request: {} }, async () => original);
    assert.equal(out.message.content, 'Let me add them.\n\nThat is all.\n\nResult: 5');
    assert.equal(out.message.role, 'assistant');
    assert.equal(out.finishReason, 'stop');
    assert.deepEqual(out.metadata, original.metadata);
    assert.equal(original.message.content, reply, 'the response from next() is not mutated');
  });

  it('returns the response unchanged when there is no executable block', async () => {
    const bridged = makeBridged();
    const original = irResponse('No code here.\n```c++\nint x;\n```');
    assert.equal(await bridged({}, async () => original), original);
    const empty = irResponse('');
    assert.equal(await bridged({}, async () => empty), empty);
  });

  it('reads text blocks from block content and keeps the other blocks', async () => {
    const bridged = makeBridged();
    const image = { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } };
    const out = await bridged({}, async () => irResponse([
      { type: 'text', text: 'Let me add them.' },
      image,
      { type: 'text', text: '```js\nprint(await add({ a: 2, b: 3 }));\n```' },
    ]));
    assert.deepEqual(out.message.content, [{ type: 'text', text: 'Let me add them.\n\nResult: 5' }, image]);
  });

  it('calls onResult with the after() result and the context, and uses formatContent', async () => {
    const seen = [];
    const context = { request: {} };
    const bridged = makeBridged({
      onResult: (result, ctx) => { seen.push([result, ctx]); },
      formatContent: (result) => `[tool results]\n${result._resultSummary}`,
    });
    const out = await bridged(context, async () => irResponse(reply));
    assert.equal(out.message.content, '[tool results]\nResult: 5');
    assert.equal(seen.length, 1);
    assert.equal(seen[0][1], context);
    assert.equal(seen[0][0]._codeResults[0].output, '5');
    assert.equal(seen[0][0]._toolCalls.length, 1);
  });

  it('rejects something that is not a code execution middleware', () => {
    assert.throws(() => toBridgeMiddleware(async () => {}), TypeError);
    assert.throws(() => toBridgeMiddleware(), TypeError);
  });
});

describe('index re-exports', () => {
  it('exports all public API', async () => {
    const mod = await import('../src/index.mjs');
    assert.equal(typeof mod.createCodeExecutionMiddleware, 'function');
    assert.equal(typeof mod.toBridgeMiddleware, 'function');
    assert.equal(typeof mod.extractCodeBlocks, 'function');
    assert.equal(typeof mod.stripCodeBlocks, 'function');
    assert.equal(typeof mod.adaptPythonisms, 'function');
    assert.equal(typeof mod.autoAwait, 'function');
    assert.equal(typeof mod.toolsToCapabilities, 'function');
    assert.equal(typeof mod.toolsToPreamble, 'function');
    assert.equal(typeof mod.formatResults, 'function');
    assert.equal(typeof mod.resultsToToolCalls, 'function');
  });
});
