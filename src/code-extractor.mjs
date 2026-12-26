/**
 * Code block extraction from LLM text output.
 * Extracted from clawser-codex.js for reuse in ai.matey middleware.
 */

import { findFencedBlocks } from './fences.mjs';

/**
 * Extract fenced code blocks from LLM text output.
 * Matches any fenced code block: ```js, ```tool_code, ```python, bare ```,
 * `~~~` fences, etc. `lang` is the first word of the fence's info string,
 * lower-cased (`''` for a bare fence).
 *
 * Returns only what a Markdown (CommonMark) reader shows as a fenced block,
 * and less where the text is unclear; see `fences.mjs`.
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
