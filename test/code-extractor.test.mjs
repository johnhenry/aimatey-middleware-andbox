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
});
