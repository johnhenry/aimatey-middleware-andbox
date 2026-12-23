/**
 * Code block extraction from LLM text output.
 * Extracted from clawser-codex.js for reuse in ai.matey middleware.
 */

// A fence line: optional indentation, then three or more backticks or
// tildes, then the info string (the rest of the line).
const FENCE_LINE_RE = /^[ \t]*(`{3,}|~{3,})(.*)$/;

/**
 * Find fenced code blocks, line by line. A fence opens on a line that starts
 * (after optional indentation) with three or more backticks or tildes; the
 * rest of that line is the info string, whose first word is the language. It
 * closes on a later line that holds only a fence of the same character, at
 * least as long. A fence that is never closed is not a block.
 *
 * Fences are matched as whole lines so that an opening fence whose language
 * is not a plain word (`c++`, `shell-session`, `js title="a"`) is still
 * recognised as an opener: otherwise its closing fence would be taken for the
 * start of a bare block, and the prose after it for code.
 *
 * @param {string} text
 * @returns {Array<{start: number, end: number, lang: string, code: string}>}
 */
function findFencedBlocks(text) {
  const blocks = [];
  let open = null;
  let pos = 0;
  for (const rawLine of text.split('\n')) {
    const lineStart = pos;
    pos += rawLine.length + 1;
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const m = FENCE_LINE_RE.exec(line);
    if (open) {
      if (m && m[1][0] === open.char && m[1].length >= open.length && m[2].trim() === '') {
        blocks.push({
          start: open.start,
          end: lineStart + rawLine.length,
          lang: open.lang,
          code: open.lines.join('\n'),
        });
        open = null;
      } else {
        open.lines.push(line);
      }
      continue;
    }
    // A backtick fence's info string cannot itself contain a backtick
    // (that is inline code such as ```x```, not a fence).
    if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
      open = {
        char: m[1][0],
        length: m[1].length,
        start: lineStart,
        lang: (m[2].trim().split(/\s+/)[0] || '').toLowerCase(),
        lines: [],
      };
    }
  }
  return blocks;
}

/**
 * Extract fenced code blocks from LLM text output.
 * Matches any fenced code block: ```js, ```tool_code, ```python, bare ```,
 * `~~~` fences, etc. `lang` is the first word of the fence's info string,
 * lower-cased (`''` for a bare fence).
 *
 * @param {string} text - LLM response text
 * @returns {Array<{lang: string, code: string}>}
 */
export function extractCodeBlocks(text) {
  const blocks = [];
  for (const { lang, code: rawCode } of findFencedBlocks(text)) {
    const code = rawCode.trim();
    if (code) blocks.push({ lang, code });
  }
  return blocks;
}

/**
 * Remove all fenced code blocks from text, leaving conversational content.
 *
 * @param {string} text - LLM response text
 * @returns {string}
 */
export function stripCodeBlocks(text) {
  let out = '';
  let last = 0;
  for (const { start, end } of findFencedBlocks(text)) {
    out += text.slice(last, start);
    last = end;
  }
  return (out + text.slice(last)).trim();
}
