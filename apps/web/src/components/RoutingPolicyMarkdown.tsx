import { Fragment, type ReactNode } from 'react';
import { tokenizeInlineMarkdown, type InlineToken } from '../lib/markdown-links.ts';

function isSafeHttpUrl(href: string): boolean {
  if (!/^https?:\/\//i.test(href)) return false;
  try {
    const parsed = new URL(href);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Split plain text on `*italic*` and `_italic_` spans (ignoring word-internal underscores). */
function renderTextWithItalic(text: string, keyPrefix: string, counter: { n: number }): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /\*([^*\n]+)\*|(?<![\w])_([^_\n]+)_(?![\w])/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) {
      out.push(<Fragment key={`${keyPrefix}-t${counter.n++}`}>{text.slice(last, match.index)}</Fragment>);
    }
    out.push(<em key={`${keyPrefix}-i${counter.n++}`}>{match[1] ?? match[2]}</em>);
    last = re.lastIndex;
  }
  if (last < text.length) {
    out.push(<Fragment key={`${keyPrefix}-t${counter.n++}`}>{text.slice(last)}</Fragment>);
  }
  return out;
}

function renderTokens(tokens: InlineToken[], keyPrefix: string, counter: { n: number }): ReactNode[] {
  return tokens.map((tok) => {
    if (tok.kind === 'code') {
      return <code key={`${keyPrefix}-c${counter.n++}`}>{tok.text}</code>;
    }
    if (tok.kind === 'bold') {
      return (
        <strong key={`${keyPrefix}-b${counter.n++}`}>
          {tok.children
            ? renderTokens(tok.children, keyPrefix, counter)
            : renderTextWithItalic(tok.text, keyPrefix, counter)}
        </strong>
      );
    }
    if (tok.kind === 'link' && isSafeHttpUrl(tok.href)) {
      return (
        <a
          key={`${keyPrefix}-a${counter.n++}`}
          href={tok.href}
          target="_blank"
          rel="noopener noreferrer"
        >
          {tok.text}
        </a>
      );
    }
    if (tok.kind === 'file-link') {
      return <Fragment key={`${keyPrefix}-t${counter.n++}`}>{tok.text}</Fragment>;
    }
    if (tok.kind === 'image') {
      return <Fragment key={`${keyPrefix}-t${counter.n++}`}>{tok.alt}</Fragment>;
    }
    return <Fragment key={`${keyPrefix}-t${counter.n++}`}>{renderTextWithItalic(tok.text, keyPrefix, counter)}</Fragment>;
  });
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const counter = { n: 0 };
  return renderTokens(tokenizeInlineMarkdown(text), keyPrefix, counter);
}

const HEADING_RE = /^(#{1,4})\s+(.*?)\s*#*\s*$/;
const FENCE_RE = /^(\s*)(`{3,}|~{3,})(.*)$/;
const LIST_ITEM_RE = /^(\s*)([-*+\u2022]|\d+[.)])\s+(.*)$/;
const BLOCKQUOTE_RE = /^\s*>\s?(.*)$/;

function isOrderedMarker(marker: string): boolean {
  return /^\d+[.)]$/.test(marker);
}

interface ParsedListItem {
  indent: number;
  ordered: boolean;
  text: string;
}

function buildListNode(
  items: ParsedListItem[],
  startIdx: number,
  baseIndent: number,
  keyPrefix: string,
): { node: ReactNode; nextIdx: number } {
  const ordered = items[startIdx].ordered;
  const children: ReactNode[] = [];
  let i = startIdx;

  while (i < items.length) {
    const item = items[i];
    if (item.indent < baseIndent) break;
    if (item.indent === baseIndent && item.ordered !== ordered) break;

    const itemKey = `${keyPrefix}-li${i}`;
    i++;
    const nested: ReactNode[] = [];
    while (i < items.length && items[i].indent > baseIndent) {
      const sub = buildListNode(items, i, items[i].indent, `${itemKey}-sub${i}`);
      nested.push(sub.node);
      i = sub.nextIdx;
    }
    children.push(
      <li key={itemKey}>
        {renderInline(item.text, itemKey)}
        {nested}
      </li>,
    );
  }

  const Tag = ordered ? 'ol' : 'ul';
  return { node: <Tag key={`${keyPrefix}-${ordered ? 'ol' : 'ul'}`}>{children}</Tag>, nextIdx: i };
}

function renderBlocks(markdown: string, keyPrefix: string): ReactNode[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let seq = 0;

  while (i < lines.length) {
    const raw = lines[i];
    if (!raw.trim()) {
      i++;
      continue;
    }

    // Fenced code block (``` or ~~~)
    const fence = FENCE_RE.exec(raw);
    if (fence) {
      const ch = fence[2].charAt(0);
      const len = fence[2].length;
      const codeLines: string[] = [];
      i++;
      while (i < lines.length) {
        const close = FENCE_RE.exec(lines[i]);
        if (close && close[2].charAt(0) === ch && close[2].length >= len && !close[3].trim()) {
          i++;
          break;
        }
        codeLines.push(lines[i]);
        i++;
      }
      blocks.push(
        <pre key={`${keyPrefix}-pre${seq++}`}>
          <code>{codeLines.join('\n')}</code>
        </pre>,
      );
      continue;
    }

    // Headings: # / ## / ### / ####
    const heading = HEADING_RE.exec(raw);
    if (heading) {
      const level = heading[1].length;
      const content = renderInline(heading[2], `${keyPrefix}-h${seq}`);
      if (level === 1) blocks.push(<h1 key={`${keyPrefix}-h${seq++}`}>{content}</h1>);
      else if (level === 2) blocks.push(<h2 key={`${keyPrefix}-h${seq++}`}>{content}</h2>);
      else if (level === 3) blocks.push(<h3 key={`${keyPrefix}-h${seq++}`}>{content}</h3>);
      else blocks.push(<h4 key={`${keyPrefix}-h${seq++}`}>{content}</h4>);
      i++;
      continue;
    }

    // Blockquote
    if (BLOCKQUOTE_RE.test(raw)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const m = BLOCKQUOTE_RE.exec(lines[i]);
        if (!m) break;
        quoteLines.push(m[1]);
        i++;
      }
      const qKey = `${keyPrefix}-bq${seq++}`;
      blocks.push(<blockquote key={qKey}>{renderBlocks(quoteLines.join('\n'), qKey)}</blockquote>);
      continue;
    }

    // Ordered / unordered list (supports indented sub-lists)
    if (LIST_ITEM_RE.test(raw)) {
      const items: ParsedListItem[] = [];
      while (i < lines.length) {
        const m = LIST_ITEM_RE.exec(lines[i]);
        if (!m) break;
        const indent = m[1].replace(/\t/g, '  ').length;
        items.push({ indent, ordered: isOrderedMarker(m[2]), text: m[3] });
        i++;
      }
      let idx = 0;
      while (idx < items.length) {
        const built = buildListNode(items, idx, items[idx].indent, `${keyPrefix}-l${seq++}`);
        blocks.push(built.node);
        idx = built.nextIdx;
      }
      continue;
    }

    // Paragraph (consecutive plain lines until blank line or block starter)
    const para: string[] = [];
    while (i < lines.length) {
      const cur = lines[i];
      if (!cur.trim() || FENCE_RE.test(cur) || HEADING_RE.test(cur) || BLOCKQUOTE_RE.test(cur) || LIST_ITEM_RE.test(cur)) {
        break;
      }
      para.push(cur.trim());
      i++;
    }
    const pKey = `${keyPrefix}-p${seq++}`;
    blocks.push(<p key={pKey}>{renderInline(para.join(' '), pKey)}</p>);
  }

  return blocks;
}

export function RoutingPolicyMarkdown(props: { text: string; keyPrefix?: string }) {
  return <div className="routing-policy-md">{renderBlocks(props.text, props.keyPrefix ?? 'rp')}</div>;
}
