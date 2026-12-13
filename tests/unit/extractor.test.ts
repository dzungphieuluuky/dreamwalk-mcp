// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';

import {
  extractReadableContent,
  snapshotHash,
  snapshotToTsv,
  type SnapshotRow,
} from '../../chrome-extension/src/background/browser-tools/extractor';

const FIXTURE = `
<nav><a href="https://example.com/nav">NavLink</a></nav>
<article>
<h1>Title Here</h1>
<p>Intro with <strong>bold</strong> and <a href="https://example.com/a">a link</a> and <code>code()</code>.</p>
<p style="display:none">secret hidden paragraph</p>
<h2>Section</h2>
<ul><li>First</li><li>Second<ul><li>Nested item</li></ul></li></ul>
<ol><li>One</li><li>Two</li></ol>
<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>
<pre><code class="language-ts">const x = 1;
const y = 2;</code></pre>
<blockquote><p>Quoted words</p></blockquote>
<img alt="A chart">
</article>
<aside><p>Boilerplate promo text</p></aside>
`;

beforeEach(() => {
  document.body.innerHTML = FIXTURE;
});

describe('snapshot TSV + hash', () => {
  const rows: SnapshotRow[] = [
    { index: 0, tag: 'button', type: 'button', label: 'Submit\tform' },
    { index: 1, tag: 'a', type: 'link', label: 'Read\nmore' },
  ];

  it('renders TSV with sanitized cells', () => {
    expect(snapshotToTsv(rows)).toBe('idx\ttype\tlabel\n0\tbutton\tSubmit form\n1\tlink\tRead more');
  });

  it('hash is stable for identical snapshots and changes with content', () => {
    expect(snapshotHash('T', 'https://x.test/', rows)).toBe(snapshotHash('T', 'https://x.test/', [...rows]));
    expect(snapshotHash('T', 'https://x.test/', rows)).not.toBe(
      snapshotHash('T', 'https://y.test/', rows),
    );
    expect(snapshotHash('T', 'https://x.test/', rows)).not.toBe(
      snapshotHash('T', 'https://x.test/', [...rows].reverse()),
    );
  });
});

describe('extractReadableContent', () => {
  it('preserves structure as Markdown in article mode', () => {
    const { content } = extractReadableContent('article', 100_000, true);
    expect(content).toContain('# Title Here');
    expect(content).toContain('## Section');
    expect(content).toContain('**bold**');
    expect(content).toContain('`code()`');
    expect(content).toContain('[a link](https://example.com/a)');
    expect(content).toContain('- First');
    expect(content).toContain('- Second');
    expect(content).toContain('  - Nested item');
    expect(content).toContain('1. One');
    expect(content).toContain('2. Two');
    expect(content).toContain('| A | B |');
    expect(content).toContain('| --- | --- |');
    expect(content).toContain('| 1 | 2 |');
    expect(content).toContain('```ts\nconst x = 1;');
    expect(content).toContain('> Quoted words');
    expect(content).toContain('(image: A chart)');
  });

  it('strips boilerplate and hidden content', () => {
    const { content } = extractReadableContent('article', 100_000, true);
    expect(content).not.toContain('NavLink');
    expect(content).not.toContain('Boilerplate promo text');
    expect(content).not.toContain('secret hidden paragraph');
  });

  it('full_text mode keeps structure but strips nav/aside chrome', () => {
    const { content } = extractReadableContent('full_text', 100_000, true);
    expect(content).toContain('# Title Here');
    expect(content).not.toContain('NavLink');
    expect(content).not.toContain('Boilerplate promo text');
  });

  it('includeLinks=false keeps anchor text without URLs', () => {
    const { content } = extractReadableContent('article', 100_000, false);
    expect(content).toContain('a link');
    expect(content).not.toContain('](https://example.com/a)');
  });

  it('truncates at maxChars and flags it', () => {
    const out = extractReadableContent('article', 40, true);
    expect(out.content.length).toBeLessThanOrEqual(40);
    expect(out.truncated).toBe(true);
  });
});
