/**
 * Pure (DOM-free) inline markdown / bare-URL tokenizer used by the chat timeline.
 *
 * Security invariants:
 * - Only `http://` and `https://` URLs (case-insensitive) can become `link`
 *   tokens. Any other scheme (`javascript:`, `file:`, `data:`, ...) degrades to
 *   plain text and is never rendered as an anchor by the consumer.
 * - Inline code spans (`` `...` ``) and fenced code blocks are handled by the
 *   caller; code content is emitted as `code` tokens and is never linkified.
 */

export type InlineToken =
  | { kind: 'text'; text: string }
  | { kind: 'link'; text: string; href: string }
  | { kind: 'code'; text: string }
  | { kind: 'bold'; text: string };

const URL_SCHEME_RE = /^https?:\/\//i;
/** Chars that terminate a bare URL body (besides whitespace). */
const URL_BODY_STOP_RE = /[\s<>"'`\u4e00-\u9fff]/;
/** Trailing punctuation stripped from bare URLs. `)` is handled separately. */
const TRAILING_PUNCT = '.,;:!?]}"\'。，；！？）》」';
/** Minimum body length after the scheme for a bare URL to be considered valid. */
const MIN_URL_BODY = 3;

function countChar(haystack: string, needle: string): number {
  let n = 0;
  for (const ch of haystack) {
    if (ch === needle) n++;
  }
  return n;
}

/**
 * Trim trailing punctuation from a raw bare-URL body. `)` is only stripped when
 * unbalanced, so `https://en.wikipedia.org/wiki/Foo_(bar)` survives intact
 * while `https://example.com/a)` loses its dangling bracket.
 */
function trimUrlTail(raw: string): string {
  let url = raw;
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (last === ')') {
      if (countChar(url, ')') > countChar(url, '(')) {
        url = url.slice(0, -1);
        continue;
      }
      break;
    }
    if (TRAILING_PUNCT.includes(last)) {
      url = url.slice(0, -1);
      continue;
    }
    break;
  }
  return url;
}

/** True when the candidate is a valid http(s) bare URL (length sanity check). */
function isHttpUrl(candidate: string): boolean {
  if (!URL_SCHEME_RE.test(candidate)) return false;
  const schemeEnd = candidate.indexOf('//') + 2;
  return candidate.length - schemeEnd >= MIN_URL_BODY;
}

/**
 * Split plain text on bare `http(s)://` URLs, returning alternating text and
 * link tokens. Everything that is not a bare URL is plain text — callers keep
 * the trailing punctuation (if any) as separate text runs.
 */
export function splitTextWithLinks(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let cursor = 0;
  let plain = '';

  const flushPlain = () => {
    if (plain) tokens.push({ kind: 'text', text: plain });
    plain = '';
  };

  while (cursor < text.length) {
    const match = /https?:\/\//i.exec(text.slice(cursor));
    if (!match) {
      plain += text.slice(cursor);
      break;
    }
    const start = cursor + match.index;
    const afterScheme = start + match[0].length;

    // Scan the URL body up to whitespace / quotes / CJK boundaries.
    let end = afterScheme;
    while (end < text.length && !URL_BODY_STOP_RE.test(text[end])) end++;

    const url = trimUrlTail(text.slice(start, end));
    if (!isHttpUrl(url)) {
      plain += text.slice(cursor, end);
      cursor = end;
      continue;
    }

    plain += text.slice(cursor, start);
    flushPlain();
    tokens.push({ kind: 'link', text: url, href: url });
    plain += text.slice(start + url.length, end);
    cursor = end;
  }

  flushPlain();
  return tokens;
}

/**
 * Single-pass inline tokenizer with the priority:
 * inline code > markdown link > bold > bare URLs > plain text.
 * Inline code content is never linkified.
 */
export function tokenizeInlineMarkdown(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let i = 0;
  let plain = '';

  const flushPlain = () => {
    if (plain) tokens.push(...splitTextWithLinks(plain));
    plain = '';
  };

  while (i < text.length) {
    // Inline code wins first: `...` is always kept verbatim.
    if (text[i] === '`') {
      const close = text.indexOf('`', i + 1);
      if (close !== -1) {
        flushPlain();
        tokens.push({ kind: 'code', text: text.slice(i + 1, close) });
        i = close + 1;
        continue;
      }
    }

    // Bold: **...**
    if (text.startsWith('**', i)) {
      const close = text.indexOf('**', i + 2);
      if (close > i + 2) {
        flushPlain();
        tokens.push({ kind: 'bold', text: text.slice(i + 2, close) });
        i = close + 2;
        continue;
      }
    }

    // Markdown link: [label](https://...) — non-http(s) schemes degrade to text.
    if (text[i] === '[') {
      const m = /^\[([^\]]+)\]\(([^()\s]+)\)/.exec(text.slice(i));
      if (m && isHttpUrl(m[2])) {
        flushPlain();
        tokens.push({ kind: 'link', text: m[1], href: m[2] });
        i += m[0].length;
        continue;
      }
    }

    plain += text[i];
    i++;
  }

  flushPlain();
  return tokens;
}
