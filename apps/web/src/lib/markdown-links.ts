/**
 * Pure (DOM-free) inline markdown / bare-URL tokenizer used by the chat timeline.
 *
 * Security invariants:
 * - Only `http://` and `https://` URLs (case-insensitive) can become `link`
 *   tokens. Any other scheme (`javascript:`, `data:`, remote/host `file:`,
 *   ...) degrades to plain text and is never rendered as an anchor.
 * - `[label](file:///...)` markdown links with a *strict* triple-slash local
 *   form become `file-link` tokens (desktop "reveal in folder" chips). Remote
 *   UNC forms (`file://host/share`, `file:////server/share`) are rejected so
 *   the renderer can never leak SMB credentials or resolve a network path.
 * - Inline code spans (`` `...` ``) are emitted as `code` tokens; the caller
 *   may linkify `http(s)` URLs inside them, but fenced blocks stay plain text.
 */

export type InlineToken =
  | { kind: 'text'; text: string }
  | { kind: 'link'; text: string; href: string }
  | { kind: 'file-link'; text: string; path: string; lineRange?: string }
  | { kind: 'code'; text: string }
  | { kind: 'image'; alt: string; src: string }
  | { kind: 'bold'; text: string; children?: InlineToken[] };

const URL_SCHEME_RE = /^https?:\/\//i;
/** Chars that terminate a bare URL body (besides whitespace). */
const URL_BODY_STOP_RE = /[\s<>"'`\u4e00-\u9fff]/;
/** Trailing punctuation stripped from bare URLs. `)` is handled separately. */
const TRAILING_PUNCT = '.,;:!?]}"\'。，；！？）》」';
/** Minimum body length after the scheme for a bare URL to be considered valid. */
const MIN_URL_BODY = 3;

/** Allowed POSIX absolute path root prefixes (avoids REST routes like `/api/...`). */
const POSIX_LOCAL_ROOT_RE =
  /^\/(?:Users|home|tmp|var|opt|etc|mnt|srv|Volumes|Library|Applications|root|private)\//;
/** Windows drive absolute path prefix (`C:\...` or `D:/...`). */
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/;
/** Chars that terminate a bare local path body (wildcards/invalid chars stay in candidate so we can reject the whole chunk). */
const PATH_BODY_STOP_RE = /[\s"'`“”‘’。、）】》，；！？：」』（）【】《》]/;
/** Trailing punctuation stripped from bare local paths (`)` and `]` are balance-checked). */
const TRAILING_PATH_PUNCT = '.,;:!}"\'。、）】》，；！？）》」』';
/** Invalid or wildcard path chars rejected anywhere in a local path candidate. */
const INVALID_PATH_CHARS_RE = /[\0\r\n*?<>|"]/;
/** Line-number / range suffixes stripped from path targets (`:42`, `:42:10`, `#L10-L20`). */
const LINE_SUFFIX_RE = /(?:#(L\d+(?:-L?\d+)?)|:(\d+(?::\d+)?))$/;
/** Chars before a bare Windows drive path that disqualify it (e.g. `fooC:\`, `https://x/C:/`). */
const WIN_PREFIX_DISALLOWED_RE = /[A-Za-z0-9_/%$:\\-]/;
/** Chars before a bare POSIX path that disqualify it (e.g. `https://a.com/home/x`, `Win/tmp/x`). */
const POSIX_PREFIX_DISALLOWED_RE = /[A-Za-z0-9_./%$:~\\-]/;
/** Chars before a bare `file:///` URL that disqualify it. */
const FILE_URL_PREFIX_DISALLOWED_RE = /[A-Za-z0-9_]/;
/** Single-pass matcher for candidate link/path starts inside plain text. */
const BARE_TOKEN_START_RE =
  /(https?:\/\/|file:\/\/\/|[A-Za-z]:[\\/]|\/(?:Users|home|tmp|var|opt|etc|mnt|srv|Volumes|Library|Applications|root|private)\/)/i;
/** Known extensionless filenames that are files rather than directories. */
const EXTENSIONLESS_FILE_NAMES = new Set([
  'dockerfile',
  'makefile',
  'license',
  'readme',
  'changelog',
  'contributing',
  'gemfile',
  'rakefile',
  'procfile',
  'vagrantfile',
  'jenkinsfile',
  'cmakelists',
]);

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
 * Trim trailing punctuation from a raw bare local path body. `)` and `]` are
 * only stripped when unbalanced so `C:\Program Files (x86)\App` survives
 * intact while `(D:\a\b.ts)` loses its dangling bracket.
 */
function trimPathTail(raw: string): string {
  let out = raw;
  while (out.length > 0) {
    const last = out[out.length - 1];
    if (last === ')') {
      if (countChar(out, ')') > countChar(out, '(')) {
        out = out.slice(0, -1);
        continue;
      }
      break;
    }
    if (last === ']') {
      if (countChar(out, ']') > countChar(out, '[')) {
        out = out.slice(0, -1);
        continue;
      }
      break;
    }
    if (TRAILING_PATH_PUNCT.includes(last)) {
      out = out.slice(0, -1);
      continue;
    }
    break;
  }
  return out;
}

/**
 * Extract an optional `:42`, `:42:10`, or `#L10-L20` suffix from a raw path
 * string, returning the pure filesystem path and optional `lineRange`.
 */
function splitLineSuffix(raw: string): { path: string; lineRange?: string } {
  const m = LINE_SUFFIX_RE.exec(raw);
  if (!m) return { path: raw };
  const base = raw.slice(0, m.index);
  if (!base) return { path: raw };
  return { path: base, lineRange: m[1] ?? m[2] };
}

/**
 * Heuristic indicating whether a local absolute path refers to a directory
 * (used only for visual chip icon / tooltip wording; actual OS open vs reveal
 * is decided by the desktop main process via `statSync`).
 */
export function isLikelyDirectoryPath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.endsWith('/') || trimmed.endsWith('\\')) return true;
  if (/^[A-Za-z]:[\\/]?$/.test(trimmed)) return true;
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  const last = parts[parts.length - 1] ?? '';
  if (!last) return true;
  if (last.startsWith('.') && last.indexOf('.', 1) === -1) return false; // dotfiles like .env / .gitignore
  if (EXTENSIONLESS_FILE_NAMES.has(last.toLowerCase())) return false;
  return !/\.[A-Za-z0-9_-]{1,12}$/.test(last);
}

/**
 * Validate a standalone local path string (e.g. an entire inline-code span
 * that may contain spaces such as `C:\Program Files\Super Agent\app` or
 * `C:\Users\dev\AppData\Local\Temp\sa-e2e-screenshots\`).
 *
 * Accepts:
 * - strict triple-slash `file:///...` URLs (delegated to `parseFileUrl`);
 * - Windows drive absolute paths (`C:\...` / `D:/...`);
 * - POSIX paths starting with an allowed real local root (`/Users/`, `/home/`,
 *   `/tmp/`, `/var/`, `/opt/`, `/etc/`, `/mnt/`, `/srv/`, `/Volumes/`,
 *   `/Library/`, `/Applications/`, `/root/`, `/private/`).
 *
 * Rejects env-var placeholders (`%TEMP%\...`, `$HOME/...`), wildcards (`*`, `?`),
 * illegal chars (`<`, `>`, `|`, `"`, NUL), REST routes (`/api/...`), and
 * shell command fragments starting with a path (e.g. `C:\app\node.exe --help`).
 */
export function parseLocalPath(raw: string): { path: string; lineRange?: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^file:\/\/\//i.test(trimmed)) return parseFileUrl(trimmed);
  if (trimmed.startsWith('%') || trimmed.startsWith('$')) return null;
  if (INVALID_PATH_CHARS_RE.test(trimmed)) return null;
  // Reject obvious shell commands / flags attached to a leading path.
  if (/\s+(?:--?[A-Za-z0-9]|&&|\|\||;)/.test(trimmed)) return null;

  const isWin = WINDOWS_DRIVE_PREFIX_RE.test(trimmed);
  const isPosix = POSIX_LOCAL_ROOT_RE.test(trimmed);
  if (!isWin && !isPosix) return null;

  const { path: cleanPath, lineRange } = splitLineSuffix(trimmed);
  if (!cleanPath || INVALID_PATH_CHARS_RE.test(cleanPath)) return null;
  if (isPosix && !POSIX_LOCAL_ROOT_RE.test(cleanPath)) return null;
  if (isWin && !WINDOWS_DRIVE_PREFIX_RE.test(cleanPath)) return null;
  return lineRange ? { path: cleanPath, lineRange } : { path: cleanPath };
}

/**
 * Parse a strictly local `file:///...` markdown link target.
 *
 * Only the triple-slash form (empty authority) is accepted — `file://host/...`
 * and `file:////server/...` (remote UNC) are rejected so SMB paths never reach
 * the OS. The path is percent-decoded; malformed escapes, NUL bytes, and UNC
 * prefixes degrade to `null` (plain text). A trailing `#L10-L20` fragment is
 * surfaced as an optional `lineRange`.
 */
function parseFileUrl(raw: string): { path: string; lineRange?: string } | null {
  if (!/^file:\/\/\//i.test(raw)) return null;

  // Keep the leading slash: `file:///D:/x` → `/D:/x`, `file:///Users/x` → `/Users/x`.
  let rest = raw.slice('file://'.length);
  let fragment = '';
  const hashIdx = rest.indexOf('#');
  if (hashIdx !== -1) {
    fragment = rest.slice(hashIdx + 1);
    rest = rest.slice(0, hashIdx);
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(rest);
  } catch {
    return null; // malformed percent-encoding
  }
  if (!decoded || decoded.includes('\0')) return null;
  if (decoded.startsWith('\\\\') || decoded.startsWith('//')) return null; // UNC

  // Windows drive URL path `/D:/foo` → `D:/foo`; POSIX keeps its leading slash.
  if (/^\/[A-Za-z]:[\\/]/.test(decoded)) decoded = decoded.slice(1);
  if (!decoded) return null;

  let lineRange: string | undefined;
  if (fragment) {
    if (!/^L\d+(?:-L?\d+)?$/.test(fragment)) return null;
    lineRange = fragment;
  }
  return { path: decoded, lineRange };
}

/** Raster image extensions that are allowed to be previewed in chat. */
const RASTER_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp)$/i;
/** Vector images are rejected everywhere: SVG can carry script payloads. */
const VECTOR_IMAGE_EXT_RE = /\.svgz?$/i;
/** Markdown image: `![alt](<target with spaces>)` / `![alt](target)` + optional title. */
const MD_IMAGE_RE =
  /^!\[([^\]]*)\]\(\s*(?:<([^>\r\n]+)>|([^()\s]+))(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'))?\s*\)/;
const MD_IMAGE_SCAN_RE =
  /!\[([^\]]*)\]\(\s*(?:<([^>\r\n]+)>|([^()\s]+))(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'))?\s*\)/g;
const EXPLICIT_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

/** Drop a trailing `?query` / `#hash` so extension checks look at the path only. */
function stripImageQueryHash(raw: string): string {
  const cut = raw.search(/[?#]/);
  return cut === -1 ? raw : raw.slice(0, cut);
}

/**
 * Resolve a markdown image `src` into a URL the chat renderer may put in `<img>`.
 *
 * - `http(s)://` targets are validated through `new URL` and passed through;
 * - same-origin `/api/...` assets (single leading slash) pass through untouched;
 * - local paths (`file:///...`, Windows drive paths, POSIX paths and plain
 *   relative paths such as `reports/assets/shot.png`) are proxied through
 *   `/api/local-image` — but only when the extension is a raster image;
 * - everything else (`javascript:`, `data:`, protocol-relative `//host`,
 *   remote `file://host`, `.svg`, ambiguous targets) returns `null` so the
 *   caller degrades to plain text instead of rendering a broken `<img>`.
 */
export function resolveChatImageSrc(src: string, projectId?: string | null): string | null {
  const raw = (src ?? '').trim();
  if (!raw) return null;

  const pathPart = stripImageQueryHash(raw);
  if (VECTOR_IMAGE_EXT_RE.test(pathPart)) return null;

  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? raw : null;
    } catch {
      return null;
    }
  }

  if (raw.startsWith('/api/')) return raw;
  if (raw.startsWith('//')) return null; // protocol-relative URL or UNC share
  if (raw.startsWith('\\')) return null; // Windows UNC share (\\server\share)

  const isWindowsAbs = /^[A-Za-z]:[\\/]/.test(raw);
  const isLocalFileUrl = /^file:\/\//i.test(raw);
  // Only the strict triple-slash `file:///` form is local; remote file URLs are rejected.
  if (isLocalFileUrl && !/^file:\/\/\//i.test(raw)) return null;
  if (!isWindowsAbs && !isLocalFileUrl && EXPLICIT_SCHEME_RE.test(raw)) return null;

  const isPosixAbs = raw.startsWith('/');
  if (!isWindowsAbs && !isLocalFileUrl && !isPosixAbs) {
    // Relative path: never allow parent-directory traversal.
    if (raw.split(/[\\/]/).some((segment) => segment === '..')) return null;
  }

  if (!RASTER_IMAGE_EXT_RE.test(pathPart)) return null;

  const scope = projectId ? `&projectId=${encodeURIComponent(projectId)}` : '';
  return `/api/local-image?path=${encodeURIComponent(raw)}${scope}`;
}

/** Scan raw text for markdown image declarations (used to build chat galleries). */
export function findInlineImages(text: string): Array<{ alt: string; src: string }> {
  const found: Array<{ alt: string; src: string }> = [];
  const pattern = new RegExp(MD_IMAGE_SCAN_RE.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const src = (match[2] ?? match[3] ?? '').trim();
    if (!src) continue;
    found.push({ alt: match[1] ?? '', src });
  }
  return found;
}

/**
 * Split plain text on bare `http(s)://` URLs, bare `file:///...` links, and
 * bare local Windows / POSIX absolute paths, returning alternating text, link,
 * and file-link tokens. Trailing punctuation stays as separate plain text.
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
    const match = BARE_TOKEN_START_RE.exec(text.slice(cursor));
    if (!match) {
      plain += text.slice(cursor);
      break;
    }
    const start = cursor + match.index;
    const matched = match[0];
    const prev = start > 0 ? text[start - 1] : '';

    // 1. Bare http(s) URL
    if (URL_SCHEME_RE.test(matched)) {
      const afterScheme = start + matched.length;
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
      continue;
    }

    // 2. Bare file:/// URL
    if (/^file:\/\/\//i.test(matched)) {
      if (prev && FILE_URL_PREFIX_DISALLOWED_RE.test(prev)) {
        plain += text.slice(cursor, start + matched.length);
        cursor = start + matched.length;
        continue;
      }
      let end = start + matched.length;
      while (end < text.length && !PATH_BODY_STOP_RE.test(text[end])) end++;
      const rawCandidate = trimPathTail(text.slice(start, end));
      const parsed = !INVALID_PATH_CHARS_RE.test(rawCandidate) ? parseFileUrl(rawCandidate) : null;
      if (!parsed) {
        plain += text.slice(cursor, end);
        cursor = end;
        continue;
      }
      plain += text.slice(cursor, start);
      flushPlain();
      tokens.push(
        parsed.lineRange
          ? { kind: 'file-link', text: parsed.path, path: parsed.path, lineRange: parsed.lineRange }
          : { kind: 'file-link', text: parsed.path, path: parsed.path },
      );
      plain += text.slice(start + rawCandidate.length, end);
      cursor = end;
      continue;
    }

    // 3. Bare Windows drive or allowed POSIX local path
    const isWin = WINDOWS_DRIVE_PREFIX_RE.test(matched);
    const isPosix = !isWin && POSIX_LOCAL_ROOT_RE.test(matched);
    if (!isWin && !isPosix) {
      // Case-insensitive regex matched wrong casing like `/users/` — skip verbatim.
      plain += text.slice(cursor, start + matched.length);
      cursor = start + matched.length;
      continue;
    }
    if (prev && (isWin ? WIN_PREFIX_DISALLOWED_RE.test(prev) : POSIX_PREFIX_DISALLOWED_RE.test(prev))) {
      plain += text.slice(cursor, start + matched.length);
      cursor = start + matched.length;
      continue;
    }

    let end = start + matched.length;
    while (end < text.length && !PATH_BODY_STOP_RE.test(text[end])) end++;
    const rawCandidate = trimPathTail(text.slice(start, end));

    // Reject wildcards / illegal chars across the whole candidate (never truncate to prefix).
    if (INVALID_PATH_CHARS_RE.test(rawCandidate)) {
      plain += text.slice(cursor, end);
      cursor = end;
      continue;
    }

    const { path: cleanPath, lineRange } = splitLineSuffix(rawCandidate);
    const validTarget = isWin
      ? WINDOWS_DRIVE_PREFIX_RE.test(cleanPath) && cleanPath.length >= 3
      : POSIX_LOCAL_ROOT_RE.test(cleanPath) && cleanPath.length > matched.length;
    if (!validTarget) {
      plain += text.slice(cursor, end);
      cursor = end;
      continue;
    }

    plain += text.slice(cursor, start);
    flushPlain();
    tokens.push(
      lineRange
        ? { kind: 'file-link', text: cleanPath, path: cleanPath, lineRange }
        : { kind: 'file-link', text: cleanPath, path: cleanPath },
    );
    plain += text.slice(start + rawCandidate.length, end);
    cursor = end;
  }

  flushPlain();
  return tokens;
}

/**
 * Tokenize the contents of an inline-code span (`` `...` ``).
 *
 * - If the entire span is a single valid local path (allowing spaces such as
 *   `` `C:\Program Files\Super Agent\app` `` or trailing slashes), return a
 *   single `file-link` token.
 * - Otherwise delegate to `splitTextWithLinks` so embedded URLs or paths inside
 *   commands (e.g. `` `cd D:\code\super-code\super-agent` ``) become clickable
 *   while surrounding command text stays plain code.
 */
export function tokenizeInlineCode(text: string): InlineToken[] {
  const whole = parseLocalPath(text);
  if (whole) {
    return [
      whole.lineRange
        ? { kind: 'file-link', text: whole.path, path: whole.path, lineRange: whole.lineRange }
        : { kind: 'file-link', text: whole.path, path: whole.path },
    ];
  }
  return splitTextWithLinks(text);
}

/** Find the closing `**` for a bold span, ignoring `**` inside inline code. */
function findBoldClose(text: string, start: number): number {
  let i = start;
  while (i < text.length - 1) {
    if (text[i] === '`') {
      const close = text.indexOf('`', i + 1);
      if (close !== -1) {
        i = close + 1;
        continue;
      }
    }
    if (text.startsWith('**', i)) return i;
    i++;
  }
  return -1;
}

/**
 * Single-pass inline tokenizer with the priority:
 * inline code > markdown image > markdown link > bold > bare URLs > plain text.
 * Inline code content is never linkified, and markdown images are matched
 * before `[label](...)` / bare URLs so `![shot](file:///D:/a.png)` is never
 * split into `!` + file-link. Whether an image token is safe to render is
 * decided later by `resolveChatImageSrc`.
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

    // Bold: **...**. Parse inner inline markdown recursively so nested
    // `code` spans render as <code> instead of leaking literal backticks.
    if (text.startsWith('**', i)) {
      const close = findBoldClose(text, i + 2);
      if (close > i + 2) {
        flushPlain();
        const inner = text.slice(i + 2, close);
        const children = tokenizeInlineMarkdown(inner);
        const bold: { kind: 'bold'; text: string; children?: InlineToken[] } = { kind: 'bold', text: inner };
        if (children.some((child) => child.kind !== 'text')) bold.children = children;
        tokens.push(bold);
        i = close + 2;
        continue;
      }
    }

    // Markdown image: ![alt](src). Wins over `[label](...)` and bare URLs so
    // `![截图](file:///D:/a.png)` stays a single image token.
    if (text[i] === '!' && text[i + 1] === '[') {
      const m = MD_IMAGE_RE.exec(text.slice(i));
      if (m) {
        const src = (m[2] ?? m[3] ?? '').trim();
        if (src) {
          flushPlain();
          tokens.push({ kind: 'image', alt: m[1] ?? '', src });
          i += m[0].length;
          continue;
        }
      }
    }

    // Markdown link: [label](https://...) or [label](file:///...).
    // Anything else (javascript:, data:, remote file://host, ...) degrades to text.
    if (text[i] === '[') {
      const m = /^\[([^\]]+)\]\(([^()\s]+)\)/.exec(text.slice(i));
      if (m) {
        if (isHttpUrl(m[2])) {
          flushPlain();
          tokens.push({ kind: 'link', text: m[1], href: m[2] });
          i += m[0].length;
          continue;
        }
        const file = parseFileUrl(m[2]);
        if (file) {
          flushPlain();
          tokens.push({ kind: 'file-link', text: m[1], path: file.path, lineRange: file.lineRange });
          i += m[0].length;
          continue;
        }
      }
    }

    plain += text[i];
    i++;
  }

  flushPlain();
  return tokens;
}

/** True for a standalone markdown thematic break (`---`, `***`, `___`). */
export function isHorizontalRule(line: string): boolean {
  return /^(?:-{3,}|\*{3,}|_{3,})$/.test(line.trim());
}

/* -------------------------------------------------------------------------- */
/* GFM tables (pure block parser)                                             */
/* -------------------------------------------------------------------------- */

export type TableAlign = 'left' | 'center' | 'right';

export interface ParsedTable {
  /** Raw (still inline-markdown) header cell texts, one per column. */
  header: string[];
  /** Per-column text alignment derived from the delimiter row. */
  aligns: TableAlign[];
  /** Raw data rows, already normalised to `aligns.length` cells. */
  rows: string[][];
}

/**
 * Scan a single line and report whether it contains at least one real `|`
 * delimiter — i.e. one that is neither backslash-escaped (`\|`) nor wrapped in
 * an inline code span (`` `a | b` ``). A line with only those kinds of pipe is
 * *not* a table row.
 */
function hasTableDelimiter(line: string): boolean {
  let i = 0;
  let inCode = false;
  let codeTicks = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '\\' && line[i + 1] === '|') {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let run = 0;
      while (line[i] === '`') {
        run++;
        i++;
      }
      if (!inCode) {
        inCode = true;
        codeTicks = run;
      } else if (run === codeTicks) {
        inCode = false;
      }
      continue;
    }
    if (ch === '|' && !inCode) return true;
    i++;
  }
  return false;
}

/**
 * Split one table row into raw cell strings.
 *
 * - A single unescaped leading and/or trailing `|` is treated as an optional
 *   frame and dropped (GFM allows `a | b` and `| a | b |`).
 * - `\|` is unescaped to a literal `|` inside the cell.
 * - A `|` inside an inline code span (`` `a | b` ``) is preserved verbatim and
 *   never splits the cell.
 */
export function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && s[s.length - 2] !== '\\') s = s.slice(0, -1);

  const cells: string[] = [];
  let cur = '';
  let i = 0;
  let inCode = false;
  let codeTicks = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\\' && s[i + 1] === '|') {
      cur += '|';
      i += 2;
      continue;
    }
    if (ch === '`') {
      let run = 0;
      while (s[i] === '`') {
        run++;
        cur += '`';
        i++;
      }
      if (!inCode) {
        inCode = true;
        codeTicks = run;
      } else if (run === codeTicks) {
        inCode = false;
      }
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  cells.push(cur.trim());
  return cells;
}

/**
 * Parse a delimiter row (`--- | :---: | ---:`) into per-column alignments.
 * Returns `null` when any cell is not a valid `:?-+:?` delimiter, which lets
 * the caller gracefully fall back to plain-text rendering for malformed input.
 */
export function parseTableAligns(separator: string): TableAlign[] | null {
  const cells = splitTableRow(separator);
  if (cells.length === 0) return null;
  const aligns: TableAlign[] = [];
  for (const raw of cells) {
    const c = raw.trim();
    if (!/^:?-+:?$/.test(c)) return null;
    const left = c.startsWith(':');
    const right = c.endsWith(':');
    aligns.push(left && right ? 'center' : right ? 'right' : 'left');
  }
  return aligns;
}

/**
 * Try to parse a GFM table starting at `lines[start]`.
 *
 * Detection follows the standard shape: header row (must contain a real pipe)
 * + delimiter row (all `:?-+:?`, same column count as the header) + zero or
 * more consecutive non-blank rows that themselves contain a real pipe. Any
 * mismatch returns `null` so partial / streaming output safely degrades to the
 * normal paragraph renderer without throwing.
 */
export function parseTableBlock(
  lines: string[],
  start: number,
): { table: ParsedTable; next: number } | null {
  const headerLine = lines[start] ?? '';
  if (!hasTableDelimiter(headerLine)) return null;

  const aligns = parseTableAligns(lines[start + 1] ?? '');
  if (!aligns) return null;

  const header = splitTableRow(headerLine);
  if (header.length !== aligns.length) return null;

  const rows: string[][] = [];
  let i = start + 2;
  while (i < lines.length) {
    const raw = lines[i];
    if (!raw.trim() || !hasTableDelimiter(raw)) break;
    const cells = splitTableRow(raw);
    rows.push(aligns.map((_, ci) => cells[ci] ?? ''));
    i++;
  }

  return { table: { header, aligns, rows }, next: i };
}
