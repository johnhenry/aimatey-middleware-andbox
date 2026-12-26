/**
 * Find the fenced code blocks of a Markdown text.
 *
 * What is found here gets executed, so the rule is: when in doubt, it is not
 * a block. Lines are read the way CommonMark reads them (block quotes, list
 * items, lazy continuation lines, HTML blocks), because a fence that is missed
 * turns the text after its closing line into "code". Where CommonMark sees a
 * block that the author may not have meant, this is stricter:
 *
 * - A block must be closed by a fence, not by the end of the text or of its
 *   list item, and a block inside a block quote is never returned.
 * - "Run this: ```js" opens no block, but its author will still write a
 *   closing line. From such a line on, a bare fence of the same character may
 *   be that closing line, so what follows it is not returned.
 * - "last_line();```" and "``` and then" do not close a block, but may be meant
 *   to. A block with such a line is not returned: it may hold the text that
 *   follows the code. (Code with such lines needs a longer fence around it.)
 */

const HTML_TAG =
  '(?:<[A-Za-z][A-Za-z0-9-]*(?:[ \\t]+[a-zA-Z_:][a-zA-Z0-9:._-]*(?:[ \\t]*=[ \\t]*(?:[^"\'=<>`\\x00-\\x20]+|\'[^\']*\'|"[^"]*"))?)*[ \\t]*/?>' +
  '|</[A-Za-z][A-Za-z0-9-]*[ \\t]*>)';

// CommonMark's seven kinds of HTML block: [start, end]. No end: a blank line.
// The last kind cannot interrupt a paragraph.
const HTML_BLOCKS = [
  [/^<(?:script|pre|textarea|style)(?:[ \t>]|$)/i, /<\/(?:script|pre|textarea|style)>/i],
  [/^<!--/, /-->/],
  [/^<\?/, /\?>/],
  [/^<![A-Za-z]/, />/],
  [/^<!\[CDATA\[/, /\]\]>/],
  [/^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t]|\/?>|$)/i, null],
  [new RegExp(`^${HTML_TAG}[ \\t]*$`), null],
];

const ATX_HEADING = /^#{1,6}(?:[ \t]|$)/;
const SETEXT_UNDERLINE = /^(?:=+|-+)[ \t]*$/;
const THEMATIC_BREAK = /^(?:(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|(?:-[ \t]*){3,})$/;
const LIST_MARKER = /^(?:[*+-]|(\d{1,9})[.)])(?=[ \t]|$)/;
// A backtick fence's info string cannot contain a backtick: that is inline code.
const OPENING_FENCE = /^(?:(`{3,})([^`]*)|(~{3,})(.*))$/;
const CLOSING_FENCE = /^(`{3,}|~{3,})[ \t]*$/;
const BLANK = /^[ \t]*$/;
const MAX_DEPTH = 50;

const trimIndent = (text) => text.replace(/^[ \t]+/, '');

/** A position in a line that counts columns, with tab stops every four. */
class Cursor {
  constructor(line) {
    this.line = line;
    this.at = 0;
    this.column = 0;
    this.left = 0; // columns still to come of a tab that is partly used
  }

  /** Width of the white space ahead, in columns. */
  indent() {
    let column = this.column + this.left;
    for (let i = this.at; ; i++) {
      if (this.line[i] === ' ') column += 1;
      else if (this.line[i] === '\t') column += 4 - (column % 4);
      else return column - this.column;
    }
  }

  /** Skip up to `count` columns of white space. */
  skip(count) {
    while (count > 0) {
      if (this.left === 0) {
        const ch = this.line[this.at];
        if (ch === ' ') this.left = 1;
        else if (ch === '\t') this.left = 4 - (this.column % 4);
        else return;
        this.at += 1;
      }
      const step = Math.min(count, this.left);
      this.left -= step;
      this.column += step;
      count -= step;
    }
  }

  /** Skip `count` characters that are not white space. */
  take(count) {
    this.at += count;
    this.column += count;
  }

  /** What is left of the line; the rest of a partly used tab as spaces. */
  rest() {
    return ' '.repeat(this.left) + this.line.slice(this.at);
  }
}

/**
 * Add to `doubted` the fence characters that `line`, which opens no block, may
 * leave open: a run of three or more, unless it is inline code (```x```) with
 * no other backticks in it.
 */
function noteStrayFences(line, doubted) {
  if (line.includes('```')) {
    const runs = line.match(/`+/g).map((run) => run.length);
    for (let i = 0; i < runs.length; i++) {
      if (runs[i] === runs[i + 1]) i += 1;
      else if (runs[i] >= 3) doubted.add('`');
    }
    if (line.includes('\\`')) doubted.add('`');
  }
  if (line.includes('~~~')) doubted.add('~');
}

/** Does `code`, a line inside `fence`, begin or end with a run that may be meant to close it? */
function mayClose(code, fence) {
  const run = fence.char.repeat(fence.length);
  const line = code.trim();
  return line.startsWith(run) || line.endsWith(run);
}

/**
 * @param {string} text
 * @returns {Array<{start: number, end: number, lang: string, code: string}>}
 *   `start` and `end` are offsets into `text`. `lang` is the first word of the
 *   info string, lower-cased. `code` comes without the indentation of the
 *   fence and of the list items around it.
 */
export function findFencedBlocks(text) {
  const blocks = [];
  const doubted = new Set();
  // The open block quotes ({ quote: true }) and list items ({ width, empty }).
  const containers = [];
  // What is open inside the innermost container: at most one of these.
  let paragraph = false;
  let html = null; // { end }
  let fence = null;

  const closeTo = (depth) => {
    // Cut off by the end of its container: its closing line may still come, and
    // so may that of a fence it held.
    if (fence) doubted.add('`').add('~');
    containers.length = depth;
    paragraph = false;
    html = null;
    fence = null;
  };

  const LINE = /([^\r\n]*)(\r\n|\n|\r|$)/g;
  for (const { 0: whole, 1: line, index: lineStart } of text.matchAll(LINE)) {
    if (whole === '') break;
    const lineEnd = lineStart + line.length;
    const cursor = new Cursor(line);

    // Which open containers does the line continue?
    let depth = 0;
    for (; depth < containers.length; depth++) {
      const container = containers[depth];
      const indent = cursor.indent();
      const rest = trimIndent(cursor.rest());
      if (container.quote) {
        if (indent > 3 || rest[0] !== '>') break;
        cursor.skip(indent);
        cursor.take(1);
        cursor.skip(1);
      } else if (rest === '') {
        if (container.empty) break;
        cursor.skip(indent);
      } else if (indent >= container.width) {
        cursor.skip(container.width);
      } else break;
    }

    // `open`: every container the line is in goes on, nothing was closed yet.
    let open = depth === containers.length;
    if (fence && open) {
      const closing = cursor.indent() <= 3 && CLOSING_FENCE.exec(trimIndent(cursor.rest()));
      if (closing && closing[1][0] === fence.char && closing[1].length >= fence.length) {
        const { start, lang, lines, trusted } = fence;
        if (trusted) blocks.push({ start, end: lineEnd, lang, code: lines.join('\n') });
        fence = null;
      } else {
        cursor.skip(fence.indent);
        const code = cursor.rest();
        fence.lines.push(code);
        if (mayClose(code, fence)) {
          fence.trusted = false;
          doubted.add(fence.char);
        }
      }
      continue;
    }
    if (html && open) {
      noteStrayFences(line, doubted);
      const rest = cursor.rest();
      if (html.end ? html.end.test(rest) : BLANK.test(rest)) html = null;
      continue;
    }

    // Which blocks does the line open?
    const enter = () => {
      if (!open || paragraph) closeTo(depth);
      open = true;
      if (depth > 0) containers[depth - 1].empty = false;
    };
    let done = false;
    while (!done) {
      if (depth > MAX_DEPTH) return blocks;
      const indent = cursor.indent();
      const rest = trimIndent(cursor.rest());
      if (indent > 3 || rest === '') break;
      const inParagraph = open && paragraph;
      const opening = OPENING_FENCE.exec(rest);
      const htmlKind = HTML_BLOCKS.findIndex(([start]) => start.test(rest));
      const marker = LIST_MARKER.exec(rest);
      if (rest[0] === '>') {
        enter();
        cursor.skip(indent);
        cursor.take(1);
        cursor.skip(1);
        containers.push({ quote: true });
        depth += 1;
      } else if (opening) {
        enter();
        const run = opening[1] ?? opening[3];
        const lang = trimIndent(opening[2] ?? opening[4]).split(/[ \t]/)[0].toLowerCase();
        const fenceAt = lineEnd - rest.length;
        fence = {
          char: run[0],
          length: run.length,
          indent,
          lang,
          trusted: !containers.some((container) => container.quote) && (lang !== '' || !doubted.has(run[0])),
          // Its own indentation goes with the block, a list marker stays.
          start: BLANK.test(text.slice(lineStart, fenceAt)) ? lineStart : fenceAt,
          lines: [],
        };
        break;
      } else if (htmlKind >= 0 && !(htmlKind === 6 && paragraph)) {
        enter();
        const end = HTML_BLOCKS[htmlKind][1];
        if (!end?.test(rest)) html = { end };
        done = true;
      } else if (inParagraph && SETEXT_UNDERLINE.test(rest)) {
        paragraph = false;
        done = true;
      } else if (ATX_HEADING.test(rest) || THEMATIC_BREAK.test(rest)) {
        enter();
        done = true;
      } else if (
        marker &&
        // An empty item, or a number other than 1, does not interrupt a paragraph.
        !(inParagraph && (BLANK.test(rest.slice(marker[0].length)) || Number(marker[1] ?? 1) !== 1))
      ) {
        enter();
        cursor.skip(indent);
        cursor.take(marker[0].length);
        const after = cursor.indent();
        const gap = after > 4 || BLANK.test(cursor.rest()) ? 1 : after;
        cursor.skip(gap);
        containers.push({ width: indent + marker[0].length + gap, empty: true });
        depth += 1;
      } else break;
    }
    if (fence && open) continue;
    noteStrayFences(line, doubted);
    if (done) continue;

    const blank = BLANK.test(cursor.rest());
    if (!open && paragraph && !blank) continue; // a lazy continuation line
    if (!open) closeTo(depth);
    if (blank) {
      paragraph = false;
      continue;
    }
    if (depth > 0) containers[depth - 1].empty = false;
    // Indented by four columns outside a paragraph: indented code.
    if (!paragraph) paragraph = cursor.indent() <= 3;
  }
  return blocks;
}
