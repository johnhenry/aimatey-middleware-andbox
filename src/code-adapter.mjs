/**
 * Code adaptation utilities for LLM-generated code.
 * Extracted from clawser-codex.js for reuse in ai.matey middleware.
 */

// Matches a dotted/indexed identifier chain, e.g. `name`, `o.city`,
// `items[0]`, `o.items[0].name` -- what typically appears inside an
// f-string's `{...}` placeholder.
const IDENT_EXPR_SOURCE = '[A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*|\\[[^\\[\\]]+\\])*';
const PLACEHOLDER_RE = new RegExp(`\\{(${IDENT_EXPR_SOURCE})\\}`, 'g');

// Matches a Python `for x in y:` loop header on its own line.
const FOR_HEADER_RE = /^(\s*)for\s+([A-Za-z_$][\w$]*)\s+in\s+(.+):[ \t]*$/;

/**
 * Light Python-to-JS transform for common patterns.
 * Handles the most frequent mismatches from models that think in Python.
 *
 * Detection/rewriting works per string literal, not per block: only actual
 * Python f-strings (`f"..."` / `f'...'`) are matched and rewritten, and the
 * `{name}` → `${name}` placeholder substitution happens on that same match,
 * in the same step. A block is never scanned for pre-existing `${` and
 * bailed out of wholesale -- genuine JS template literals (backtick
 * strings) are simply never matched by the f-string patterns below, so
 * they pass through completely untouched even when they sit right next to
 * an f-string that needs rewriting in the same block. (An earlier version
 * detected f-strings and rewrote `{...}` placeholders as two separate
 * global passes -- convert every `f"..."`/`f'...'` to backticks, *then*
 * rewrite `{...}` inside every backtick string -- which meant the second
 * pass couldn't tell a freshly-converted f-string apart from a real
 * template literal that already had its own `${...}`, and would
 * double-dollar it into `$${...}`. The whole-block bail-out on `${` was a
 * blunt fix for that: it also incorrectly skipped f-strings that
 * legitimately coexisted with a real template literal elsewhere in the
 * same block.)
 *
 * @param {string} code
 * @returns {string}
 */
export function adaptPythonisms(code) {
  // Walk the code one string literal at a time. Text outside string literals
  // gets True/False/None → true/false/null; an f-string (`f"..."` / `f'...'`,
  // where the `f` is not the tail of an identifier or of another string's
  // contents) becomes a template literal, with every {name}, {o.city},
  // {items[0]} placeholder rewritten to ${...} in the same step; every other
  // string literal -- including a real backtick template literal with its
  // own ${...} -- is copied through byte for byte.
  let adapted = '';
  let plainStart = 0;
  let i = 0;
  while (i < code.length) {
    const quote = code[i];
    if (quote !== '"' && quote !== "'" && quote !== '`') {
      i++;
      continue;
    }
    const end = findStringEnd(code, i);
    if (end === -1) {
      // Unterminated (an apostrophe in a comment, say): not a string.
      i++;
      continue;
    }
    const isFString = quote !== '`' && code[i - 1] === 'f' && !/[\w$]/.test(code[i - 2] ?? '');
    adapted += adaptKeywords(code.slice(plainStart, isFString ? i - 1 : i));
    adapted += isFString
      ? '`' + code.slice(i + 1, end - 1).replace(PLACEHOLDER_RE, '${$1}') + '`'
      : code.slice(i, end);
    i = end;
    plainStart = end;
  }
  adapted += adaptKeywords(code.slice(plainStart));
  // `# comment` (full-line only) → `// comment`
  adapted = adapted.replace(/^([ \t]*)#(.*)$/gm, '$1//$2');
  // simple `for x in y:` blocks → JS for-of loops with braces
  adapted = adaptForLoops(adapted);
  return adapted;
}

// True/False/None → true/false/null, for text outside string literals.
function adaptKeywords(text) {
  return text
    .replace(/\bTrue\b/g, 'true')
    .replace(/\bFalse\b/g, 'false')
    .replace(/\bNone\b/g, 'null');
}

/**
 * Index just past the string literal that opens at `start`, or -1 when it is
 * not closed. `'...'` and `"..."` must close on the same line; a backtick
 * string may span lines. Backslash escapes are skipped.
 *
 * @param {string} code
 * @param {number} start - index of the opening quote
 * @returns {number}
 */
function findStringEnd(code, start) {
  const quote = code[start];
  for (let i = start + 1; i < code.length; i++) {
    const ch = code[i];
    if (ch === '\\') {
      i++;
    } else if (ch === quote) {
      return i + 1;
    } else if (ch === '\n' && quote !== '`') {
      return -1;
    }
  }
  return -1;
}

/**
 * Rewrite simple, flat/nested `for x in y:` Python loop headers into JS
 * `for (const x of y) {` and close the block with `}` based on
 * indentation, since JS blocks are brace-delimited rather than
 * indentation-delimited. Only handles a single loop variable (no tuple
 * unpacking) and a header that is the entire line (nothing trailing the
 * `:` besides whitespace).
 *
 * @param {string} code
 * @returns {string}
 */
function adaptForLoops(code) {
  const lines = code.split('\n');
  const out = [];
  const stack = []; // { indentStr }

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed !== '') {
      const indent = line.match(/^[ \t]*/)[0].length;
      while (stack.length && indent <= stack[stack.length - 1].indent) {
        out.push(stack.pop().indentStr + '}');
      }
    }

    const m = line.match(FOR_HEADER_RE);
    if (m) {
      const [, indentStr, varName, iterable] = m;
      out.push(`${indentStr}for (const ${varName} of ${iterable}) {`);
      stack.push({ indent: indentStr.length, indentStr });
      continue;
    }

    out.push(line);
  }

  while (stack.length) {
    out.push(stack.pop().indentStr + '}');
  }

  return out.join('\n');
}

/**
 * Auto-insert `await` before async calls that the model forgot to await.
 * Handles: print(...), browser_*(...), and custom function names.
 * Only adds await if not already preceded by await, and only for a call:
 * a match inside a string literal or a comment, a method call
 * (`obj.print()`) and a function declaration (`function print() {}`) are
 * left alone.
 *
 * @param {string} code
 * @param {string[]} [asyncFnPatterns] - Additional function name patterns to auto-await
 * @returns {string}
 */
export function autoAwait(code, asyncFnPatterns = []) {
  // await before print() calls
  code = insertAwait(code, /()(?<!\bawait\s+)(\bprint\s*\()/g);

  // await before browser_* tool calls at statement level
  code = insertAwait(code, /(^|;\s*)(?!await\s)(browser_\w+\s*\()/gm);

  // Auto-await additional patterns
  for (const pattern of asyncFnPatterns) {
    code = insertAwait(code, new RegExp(`()(?<!\\bawait\\s+)(\\b${pattern}\\s*\\()`, 'g'));
  }

  return code;
}

// String literals (single, double, backtick) and comments: text in which a
// match is not a call.
const NON_CODE_RE = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|(['"`])(?:(?!\1|\\).|\\.)*\1/g;

/**
 * Put `await ` before every call matched by `re`, whose two capture groups
 * are (text to keep before the call)(the call up to its opening paren).
 *
 * @param {string} code
 * @param {RegExp} re
 * @returns {string}
 */
function insertAwait(code, re) {
  const ranges = [];
  for (const m of code.matchAll(NON_CODE_RE)) {
    ranges.push([m.index, m.index + m[0].length]);
  }
  return code.replace(re, (match, prefix, call, offset) => {
    const callStart = offset + prefix.length;
    if (ranges.some(([s, e]) => callStart >= s && callStart < e)) return match;
    const before = code.slice(0, callStart);
    // `obj.print(` / `obj?.print(` is a method of something else (but
    // `...print(` is a spread of the call).
    if (/(?<!\.\.)\.\s*$/.test(before)) return match;
    // `function print(` / `function* print(` declares, it does not call.
    if (/\bfunction\s*\*?\s*$/.test(before)) return match;
    return prefix + 'await ' + call;
  });
}
