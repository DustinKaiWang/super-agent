import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RoutingPolicyMarkdown } from '../src/components/RoutingPolicyMarkdown.tsx';

function render(text: string): string {
  return renderToStaticMarkup(createElement(RoutingPolicyMarkdown, { text }));
}

describe('RoutingPolicyMarkdown headings', () => {
  it('renders a level-1 heading as <h1> without leaking the raw #', () => {
    const html = render('# 一级标题');
    assert.match(html, /<h1>一级标题<\/h1>/);
    assert.ok(!html.includes('#'), `raw # should not survive: ${html}`);
    assert.ok(!html.includes('<p>'), `heading must not fall into a paragraph: ${html}`);
  });

  it('keeps level-2 to level-4 headings unchanged', () => {
    const html = render(['## 二级标题', '### 三级标题', '#### 四级标题'].join('\n\n'));
    assert.match(html, /<h2>二级标题<\/h2>/);
    assert.match(html, /<h3>三级标题<\/h3>/);
    assert.match(html, /<h4>四级标题<\/h4>/);
    assert.ok(!html.includes('#'), `raw # should not survive: ${html}`);
  });

  it('strips optional closing hashes and keeps inline formatting', () => {
    const html = render('# 一级标题 #\n\n正文 **加粗** 与 `代码`。');
    assert.match(html, /<h1>一级标题<\/h1>/);
    assert.match(html, /<strong>加粗<\/strong>/);
    assert.match(html, /<code>代码<\/code>/);
  });

  it('does not treat a bare # or a hash-prefixed word as a heading', () => {
    const html = render('#hashtag 不是标题');
    assert.ok(!html.includes('<h1>'), `unexpected heading: ${html}`);
    assert.match(html, /<p>#hashtag 不是标题<\/p>/);
  });

  it('breaks a paragraph when a level-1 heading follows', () => {
    const html = render('前一段。\n# 一级标题\n后一段。');
    assert.match(html, /<p>前一段。<\/p><h1>一级标题<\/h1><p>后一段。<\/p>/);
  });

  it('still renders lists and fenced code unchanged', () => {
    const html = render(['- 列表项', '', '```', '# 代码块里的注释', '```'].join('\n'));
    assert.match(html, /<ul><li>列表项<\/li><\/ul>/);
    assert.match(html, /<pre><code># 代码块里的注释<\/code><\/pre>/);
    assert.ok(!html.includes('<h1>'), `fenced code must stay literal: ${html}`);
  });
});
