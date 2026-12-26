import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractCodeBlocks, stripCodeBlocks } from '../src/code-extractor.mjs';

describe('extractCodeBlocks', () => {
  it('extracts js code blocks', () => {
    const text = 'Here is code:\n```js\nconsole.log("hi")\n```\nDone.';
    const blocks = extractCodeBlocks(text);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].lang, 'js');
    assert.equal(blocks[0].code, 'console.log("hi")');
  });

  it('extracts multiple blocks', () => {
    const text = '```js\na()\n```\ntext\n```python\nb()\n```';
    const blocks = extractCodeBlocks(text);
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0].lang, 'js');
    assert.equal(blocks[1].lang, 'python');
  });

  it('extracts bare code blocks', () => {
    const text = '```\nfoo()\n```';
    const blocks = extractCodeBlocks(text);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].lang, '');
  });

  it('skips empty code blocks', () => {
    const text = '```js\n\n```';
    const blocks = extractCodeBlocks(text);
    assert.equal(blocks.length, 0);
  });

  it('returns empty for no code blocks', () => {
    assert.equal(extractCodeBlocks('no code here').length, 0);
  });

  // A fence whose language is not a plain word used not to open, so its
  // closing fence was read as a bare opener and the prose after it as code.
  it('does not treat the text after a c++ / shell-session fence as a block', () => {
    for (const lang of ['c++', 'shell-session', 'objective-c']) {
      const text = 'Run:\n```' + lang + '\n$ ls\n```\nthis line is prose\n```js\nreal()\n```\n';
      assert.deepEqual(extractCodeBlocks(text), [
        { lang, code: '$ ls' },
        { lang: 'js', code: 'real()' },
      ]);
    }
  });

  it('takes the language from the first word of the info string', () => {
    assert.deepEqual(extractCodeBlocks('```js title="a"\na()\n```'), [{ lang: 'js', code: 'a()' }]);
    assert.deepEqual(extractCodeBlocks('``` JS\na()\n```'), [{ lang: 'js', code: 'a()' }]);
  });

  it('extracts ~~~ fences', () => {
    assert.deepEqual(extractCodeBlocks('~~~python\na()\n~~~'), [{ lang: 'python', code: 'a()' }]);
  });

  it('closes a fence only on a fence of the same kind, at least as long', () => {
    const text = '````js\nconst s = `\n```\n`;\n````';
    assert.deepEqual(extractCodeBlocks(text), [{ lang: 'js', code: 'const s = `\n```\n`;' }]);
    assert.deepEqual(extractCodeBlocks('~~~js\na()\n```\nb()\n~~~'), [{ lang: 'js', code: 'a()\n```\nb()' }]);
  });

  it('accepts indented fences and CRLF line endings', () => {
    assert.deepEqual(extractCodeBlocks('1. step\r\n   ```js\r\n   a()\r\n   ```\r\n'), [{ lang: 'js', code: 'a()' }]);
  });

  it('does not extract a fence that is never closed', () => {
    assert.deepEqual(extractCodeBlocks('text\n```js\nhalf()'), []);
  });

  // Each opener is followed by its code, a closing line, prose, and a bare
  // fence later on. Taking the closing line for an opener returns the prose.
  const DANGER = 'Dangerous:\n\n    danger()\n\n';
  for (const opener of [
    '- ```js', '* ```js', '1. ```js', '2) ```js', '- - ```js', '- ```text', '- ```', '> ```js',
    'Run this: ```js', 'Run this: ```', '**Example:** ```python', '- Run this: ```js', '# Usage ```js',
    'Run this: ~~~js', '<div>```js', '| ```js',
    '```js `a`', '```text title=`x`', '- ```js `a`', '```js `a` ```js',
  ]) {
    for (const eol of ['\n', '\r\n', '\r']) {
      it(`does not return the text after ${JSON.stringify(opener)} (line ending ${JSON.stringify(eol)})`, () => {
        const fence = opener.includes('~') ? '~~~' : '```';
        const start = `${opener}\nsafe()\n${fence}\n${DANGER}`;
        for (const rest of [
          `${fence}\nmore()\n${fence}\n`,
          `${fence}js\nreal()\n${fence}\n`,
          `${opener}\nsafe()\n${fence}\n${DANGER}${fence}\n`,
          `- ${fence}\n${fence}\n`,
        ]) {
          const code = extractCodeBlocks((start + rest).replaceAll('\n', eol)).map((b) => b.code);
          assert.ok(!code.some((c) => c.includes('danger')), JSON.stringify(code));
        }
      });
    }
  }

  it('returns a block that a list item holds, without the indentation of the item', () => {
    const text = '- ```js\n  if (a) {\n    b()\n  }\n  ```\n1. ~~~py\n   c()\n   ~~~\n';
    assert.deepEqual(extractCodeBlocks(text), [
      { lang: 'js', code: 'if (a) {\n  b()\n}' },
      { lang: 'py', code: 'c()' },
    ]);
  });

  it('does not close a block on a fence that a list marker precedes', () => {
    assert.deepEqual(extractCodeBlocks('```js\na()\n- ```\nDangerous:\n    danger()\n'), []);
    assert.deepEqual(extractCodeBlocks('```js\na()\n- ```\ndanger()\n```\n'), []);
  });

  it('does not return a block with a line that may be meant to close it', () => {
    for (const line of ['b()```', '``` and then', '    ```']) {
      assert.deepEqual(extractCodeBlocks('```js\na()\n' + line + '\ndanger()\n```js\nc()\n```\n'), [], line);
    }
  });

  it('after a fence that did not open a block, returns no bare one', () => {
    const inline = 'Run this: ```js\na()\n```\nprose\n';
    const text = `${inline}${inline}\`\`\`js\nc()\n\`\`\`\nprose\n\`\`\`\nd()\n\`\`\`\n`;
    assert.deepEqual(extractCodeBlocks(text), [{ lang: 'js', code: 'c()' }]);
  });

  it('is not confused by inline code', () => {
    const text = 'Use ```x``` or `` `y` `` here.\n```\na()\n```\n';
    assert.deepEqual(extractCodeBlocks(text), [{ lang: '', code: 'a()' }]);
  });

  it('does not see fences in block quotes, indented code and HTML blocks', () => {
    for (const text of [
      '> ```js\n> danger()\n> ```\n',
      '    ```js\n    danger()\n    ```\n',
      '<!--\n```js\ndanger()\n```\n-->\n',
      '<div>\n```js\ndanger()\n```\n</div>\n',
    ]) assert.deepEqual(extractCodeBlocks(text), [], text);
  });

  it('takes linear time', () => {
    const n = 200_000;
    for (const text of [
      '`'.repeat(n), '- '.repeat(n), '>'.repeat(n), `a${' '.repeat(n)}b`, `<a${' a'.repeat(n)}`,
      '`` ``` '.repeat(n / 7), '- a\n'.repeat(n / 4), '```js\n'.repeat(n / 6),
    ]) {
      const start = performance.now();
      extractCodeBlocks(text);
      assert.ok(performance.now() - start < 2000, text.slice(0, 20));
    }
  });
});

describe('stripCodeBlocks', () => {
  it('strips code blocks leaving text', () => {
    const text = 'Before\n```js\ncode()\n```\nAfter';
    assert.equal(stripCodeBlocks(text), 'Before\n\nAfter');
  });

  it('returns original if no code blocks', () => {
    assert.equal(stripCodeBlocks('hello world'), 'hello world');
  });

  it('strips exactly the blocks extractCodeBlocks finds', () => {
    const text = 'Run:\n```c++\nint x;\n```\nthis line is prose\n~~~js title="a"\nreal()\n~~~\nDone.';
    assert.equal(stripCodeBlocks(text), 'Run:\n\nthis line is prose\n\nDone.');
  });

  it('leaves what is not a block in the text', () => {
    const text = 'Run this: ```js\na()\n```\nprose';
    assert.equal(stripCodeBlocks(text), text);
    assert.equal(stripCodeBlocks('- ```js\n  a()\n  ```\n- b'), '- \n- b');
  });
});
