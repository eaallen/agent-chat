// How the owner's page reads the Markdown in messages. The tree is checked here as a short text: <tag>children</tag>.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse, plainText } from '../app/markdown.js';

const show = (item) => (typeof item === 'string' ? item : `<${item.tag}${item.href ? ` ${item.href}` : ''}${item.start > 1 ? ` ${item.start}` : ''}${item.checked === undefined ? '' : ` ${item.checked}`}>${item.children.map(show).join('')}</${item.tag}>`);
const check = (text, expected) => assert.equal(parse(text).map(show).join(''), expected, text);

test('bold, italic, struck and code', () => {
  check('**bold** and *it* and _it_ and ~~no~~ and `x < y`', '<p><strong>bold</strong> and <em>it</em> and <em>it</em> and <del>no</del> and <code>x < y</code></p>');
  check('**a *b* c**', '<p><strong>a <em>b</em> c</strong></p>');
  check('**a *b***', '<p><strong>a <em>b</em></strong></p>');
  check('***both***', '<p><strong><em>both</em></strong></p>');
  check('`` a ` b `` and **`x**y`**', '<p><code>a ` b</code> and <strong><code>x**y</code></strong></p>');
});

test('text that only looks like marks stays as it is', () => {
  for (const text of ['my_file_name.js', '2 * 3 * 4', 'a ** b', '5 > 3', '**open', '`open', '#general is a channel', '@muse hi', 'a_b_', '~/x and ~y']) {
    check(text, `<p>${text}</p>`);
  }
  check('\\*not\\* \\`code\\`', '<p>*not* `code`</p>');
});

test('lists, nested, numbered and with tasks', () => {
  check('Files:\n- one\n- **two**\n\nAfter', '<p>Files:</p><ul><li><p>one</p></li><li><p><strong>two</strong></p></li></ul><p>After</p>');
  check('- a\n  - b\n    - c\n  - d\n- e', '<ul><li><p>a</p><ul><li><p>b</p><ul><li><p>c</p></li></ul></li><li><p>d</p></li></ul></li><li><p>e</p></li></ul>');
  check('3. three\n4. four', '<ol 3><li><p>three</p></li><li><p>four</p></li></ol>');
  check('1. a\n\n2. b\n\n   more\n3. c', '<ol><li><p>a</p></li><li><p>b</p><p>more</p></li><li><p>c</p></li></ol>');
  check('1. a\n   - x\n2. b', '<ol><li><p>a</p><ul><li><p>x</p></li></ul></li><li><p>b</p></li></ol>');
  check('- [ ] to do\n- [x] done', '<ul><li false><p>to do</p></li><li true><p>done</p></li></ul>');
  check('- a line\ngoes on', '<ul><li><p>a line\ngoes on</p></li></ul>');
  check('- x\n  ```\n  a\n    b\n  ```', '<ul><li><p>x</p><pre><code>a\n  b</code></pre></li></ul>');
  check('It was in\n2026. Then', '<p>It was in\n2026. Then</p>');
});

test('code blocks keep everything in them', () => {
  check('Run:\n```js\nconst a = `**x**`;\n\n  # no\n```\ndone', '<p>Run:</p><pre><code>const a = `**x**`;\n\n  # no</code></pre><p>done</p>');
  check('```\nnever closed', '<pre><code>never closed</code></pre>');
  check('````\n```\n````', '<pre><code>```</code></pre>');
});

test('headings, quotes, rules, tables and line breaks', () => {
  check('# Big\n### Small ###\ntext', '<h4>Big</h4><h6>Small</h6><p>text</p>');
  check('> said\n> - x\n\nme', '<blockquote><p>said</p><ul><li><p>x</p></li></ul></blockquote><p>me</p>');
  check('a\n\n---\nb', '<p>a</p><hr></hr><p>b</p>');
  check('one\ntwo', '<p>one\ntwo</p>');
  check('| a | b |\n|---|:-:|\n| `1` | x \\| y |\n| 2 |', '<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td><code>1</code></td><td>x | y</td></tr><tr><td>2</td><td></td></tr></tbody></table>');
  check('a | b', '<p>a | b</p>');
});

test('links go to web and mail addresses only, and images become links', () => {
  check('[docs](https://a.example/x_(y)) now', '<p><a https://a.example/x_(y)>docs</a> now</p>');
  check('See https://a.example/a_b_c, or (https://b.example/).', '<p>See <a https://a.example/a_b_c>https://a.example/a_b_c</a>, or (<a https://b.example/>https://b.example/</a>).</p>');
  check('**https://a.example/x**', '<p><strong><a https://a.example/x>https://a.example/x</a></strong></p>');
  check('![chart](https://a.example/c.png)', '<p><a https://a.example/c.png>chart</a></p>');
  for (const bad of ['[x](javascript:alert(1))', '[x](JaVaScRiPt:alert(1))', '[x](data:text/html,hi)', '[x](/api/paused)', '[x](//evil.example)', '[x](vbscript:x)']) check(bad, `<p>${bad}</p>`);
});

test('only known elements are ever made', () => {
  const text = '<script>alert(1)</script> <img src=x onerror=alert(1)>\n<b>no</b>\n- <i>x</i>\n\n| <u>a</u> |\n|---|\n| <svg/onload=x> |';
  const tags = new Set();
  const walk = (item) => typeof item !== 'string' && (tags.add(item.tag), item.children.forEach(walk));
  parse(text).forEach(walk);
  for (const tag of tags) assert.match(tag, /^(p|ul|li|table|thead|tbody|tr|th|td)$/);
  check('<b>no</b>', '<p><b>no</b></p>');
});

test('the largest odd messages are read quickly', () => {
  for (const piece of ['*', '**a ', '_a ', '`', '``a`', '[', '[a](', '> ', '- ', '|', '~~a', '<', 'https://', '*a **b ', '  - x\n', '|-', '\\', '> - ', '\n']) {
    const started = performance.now();
    parse(piece.repeat(Math.ceil(16000 / piece.length)));
    const took = performance.now() - started;
    assert.ok(took < 1000, `${JSON.stringify(piece)} took ${Math.round(took)} ms`);
  }
});

test('plain text for a short quote has no marks', () => {
  assert.equal(plainText('**Done.** See:\n- `one`\n- two\n\n[docs](https://a.example/)'), 'Done. See: one two docs');
});
