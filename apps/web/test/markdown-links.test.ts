import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { splitTextWithLinks, tokenizeInlineMarkdown } from '../src/lib/markdown-links.ts';

function texts(tokens: ReturnType<typeof tokenizeInlineMarkdown>): string {
  return tokens
    .map((t) => {
      if (t.kind === 'link') return `${t.text}|${t.href}`;
      if (t.kind === 'bold') return `**${t.text}**`;
      if (t.kind === 'code') return `\`${t.text}\``;
      return t.text;
    })
    .join('');
}

function linkTokens(tokens: ReturnType<typeof tokenizeInlineMarkdown>) {
  return tokens.filter((t) => t.kind === 'link') as Array<{ kind: 'link'; text: string; href: string }>;
}

describe('splitTextWithLinks', () => {
  it('linkifies bare https:// URLs', () => {
    const tokens = splitTextWithLinks('see https://example.com/docs for details');
    assert.deepEqual(tokens, [
      { kind: 'text', text: 'see ' },
      { kind: 'link', text: 'https://example.com/docs', href: 'https://example.com/docs' },
      { kind: 'text', text: ' for details' },
    ]);
  });

  it('linkifies bare http:// URLs', () => {
    const tokens = splitTextWithLinks('http://localhost:3000/api');
    assert.equal(tokens.length, 1);
    assert.equal(tokens[0].kind, 'link');
    assert.equal(tokens[0].href, 'http://localhost:3000/api');
  });

  it('handles URLs tight against Chinese text', () => {
    const tokens = splitTextWithLinks('访问https://example.com/docs查看详情');
    assert.deepEqual(tokens, [
      { kind: 'text', text: '访问' },
      { kind: 'link', text: 'https://example.com/docs', href: 'https://example.com/docs' },
      { kind: 'text', text: '查看详情' },
    ]);
  });

  it('strips trailing sentence punctuation', () => {
    const tokens = splitTextWithLinks('https://example.com/docs，然后说。');
    const link = linkTokens(tokens)[0];
    assert.equal(link.href, 'https://example.com/docs');
    assert.ok(tokens.some((t) => t.kind === 'text' && t.text.includes('，')));
  });

  it('strips a dangling trailing period', () => {
    const tokens = splitTextWithLinks('at https://example.com/a.');
    assert.deepEqual(tokens, [
      { kind: 'text', text: 'at ' },
      { kind: 'link', text: 'https://example.com/a', href: 'https://example.com/a' },
      { kind: 'text', text: '.' },
    ]);
  });

  it('strips an unbalanced trailing bracket', () => {
    const tokens = splitTextWithLinks('(see https://example.com/a)');
    const link = linkTokens(tokens)[0];
    assert.equal(link.href, 'https://example.com/a');
  });

  it('keeps balanced parentheses in Wikipedia URLs', () => {
    const tokens = splitTextWithLinks('read https://en.wikipedia.org/wiki/Foo_(bar) now');
    const link = linkTokens(tokens)[0];
    assert.equal(link.href, 'https://en.wikipedia.org/wiki/Foo_(bar)');
  });

  it('accepts case-insensitive schemes but keeps the original casing', () => {
    const tokens = splitTextWithLinks('HTTP://Example.COM/A');
    assert.deepEqual(tokens, [{ kind: 'link', text: 'HTTP://Example.COM/A', href: 'HTTP://Example.COM/A' }]);
  });

  it('rejects truncated schemes like "https://" with no body', () => {
    assert.ok(!splitTextWithLinks('broken https:// link').some((t) => t.kind === 'link'));
  });
});

describe('tokenizeInlineMarkdown', () => {
  it('keeps inline code as code tokens without linkifying inner URLs', () => {
    const tokens = tokenizeInlineMarkdown('run `https://example.com` now');
    assert.deepEqual(tokens, [
      { kind: 'text', text: 'run ' },
      { kind: 'code', text: 'https://example.com' },
      { kind: 'text', text: ' now' },
    ]);
    assert.equal(linkTokens(tokens).length, 0);
  });

  it('parses markdown links to link tokens', () => {
    const tokens = tokenizeInlineMarkdown('docs: [Super Agent](https://example.com/guide)');
    assert.deepEqual(tokens, [
      { kind: 'text', text: 'docs: ' },
      { kind: 'link', text: 'Super Agent', href: 'https://example.com/guide' },
    ]);
  });

  it('round-trips plain content through the tokenizer', () => {
    assert.equal(
      texts(tokenizeInlineMarkdown('**bold** and `code` and https://example.com/a')),
      '**bold** and `code` and https://example.com/a|https://example.com/a',
    );
  });

  it('parses bold spans', () => {
    const tokens = tokenizeInlineMarkdown('a **bold** b');
    assert.deepEqual(tokens, [
      { kind: 'text', text: 'a ' },
      { kind: 'bold', text: 'bold' },
      { kind: 'text', text: ' b' },
    ]);
  });

  it('never turns javascript: markdown links into link tokens', () => {
    const tokens = tokenizeInlineMarkdown('[x](javascript:alert(1))');
    assert.equal(linkTokens(tokens).length, 0);
    assert.ok(tokens.every((t) => t.kind === 'text'));
  });

  it('never turns file: markdown links into link tokens', () => {
    const tokens = tokenizeInlineMarkdown('[f](file:///C:/a.exe)');
    assert.equal(linkTokens(tokens).length, 0);
    assert.ok(tokens.every((t) => t.kind === 'text'));
  });

  it('never turns data: markdown links into link tokens', () => {
    const tokens = tokenizeInlineMarkdown('[d](data:text/html,<script>alert(1)</script>)');
    assert.equal(linkTokens(tokens).length, 0);
  });

  it('never linkifies bare non-http schemes in plain text', () => {
    assert.equal(linkTokens(splitTextWithLinks('open file:///C:/a.exe and data:text/html,<b>hi</b>')).length, 0);
    assert.equal(linkTokens(splitTextWithLinks('evil javascript:alert(1)')).length, 0);
  });

  it('does not linkify URLs inside inline code even with markdown around', () => {
    const tokens = tokenizeInlineMarkdown('`https://example.com` and [docs](https://example.com/docs)');
    assert.deepEqual(
      tokens.map((t) => t.kind),
      ['code', 'text', 'link'],
    );
    assert.equal(tokens[1].kind === 'text' && tokens[1].text, ' and ');
    assert.equal(linkTokens(tokens)[0].href, 'https://example.com/docs');
  });
});
