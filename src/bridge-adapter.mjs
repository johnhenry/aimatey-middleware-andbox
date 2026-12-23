/**
 * Adapter from this package's `{ after(response) }` middleware object to the
 * `(context, next)` middleware function an aimatey-core Bridge takes.
 */

/**
 * The default reply text after code ran: the model's prose with the code
 * blocks removed, then the result summary.
 *
 * @param {{_cleanText?: string, _resultSummary?: string}} result
 * @returns {string}
 */
function foldResults(result) {
  return `${result._cleanText ?? ''}\n\n${result._resultSummary ?? ''}`.trim();
}

/**
 * Wrap a code execution middleware (the object returned by
 * `createCodeExecutionMiddleware()`) as an aimatey-core `bridge.use()`
 * middleware function.
 *
 * The returned function awaits `next()`, reads the reply text from
 * `response.message.content` (a string, or an array of content blocks whose
 * `{ type: 'text', text }` blocks are joined with a newline), and runs it
 * through `middleware.after()`. When no code block ran, the response is
 * returned unchanged. Otherwise the reply text is replaced with
 * `formatContent(result)` -- by default the prose without its code blocks,
 * a blank line, then `_resultSummary`. With block content, the text blocks
 * are replaced by one text block and the other blocks are kept.
 *
 * Only the non-streaming chain is covered: register it with `bridge.use()`.
 *
 * @param {{ after: (response: object) => Promise<object> }} middleware
 * @param {object} [options]
 * @param {(result: object) => string} [options.formatContent] - Build the reply text from the `after()` result (`_codeResults`, `_toolCalls`, `_cleanText`, `_resultSummary`).
 * @param {(result: object, context: object) => void | Promise<void>} [options.onResult] - Called with the `after()` result (and the Bridge's context) each time code ran, before the reply is rewritten.
 * @returns {(context: object, next: () => Promise<object>) => Promise<object>}
 */
export function toBridgeMiddleware(middleware, options = {}) {
  if (!middleware || typeof middleware.after !== 'function') {
    throw new TypeError(
      'toBridgeMiddleware: expected the object returned by createCodeExecutionMiddleware() (it needs an `after` function).'
    );
  }
  const { formatContent = foldResults, onResult } = options;

  return async function codeExecution(context, next) {
    const response = await next();
    const content = response?.message?.content;
    const isBlocks = Array.isArray(content);
    const text = isBlocks
      ? content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
      : content;
    if (typeof text !== 'string' || !text) return response;

    const result = await middleware.after({ content: text });
    if (!result?._codeResults) return response;

    if (onResult) await onResult(result, context);
    const replyText = formatContent(result);
    return {
      ...response,
      message: {
        ...response.message,
        content: isBlocks
          ? [{ type: 'text', text: replyText }, ...content.filter(b => b?.type !== 'text')]
          : replyText,
      },
    };
  };
}
