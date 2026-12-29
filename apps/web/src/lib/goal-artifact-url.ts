/** Pure Goal artifact / report-asset URL helpers (same-origin `/api/goals/...` URLs). */
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const HTTP_RE = /^https?:\/\//i;
const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:(?:[\\/]|$)/;
const DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp|bmp|ico|avif|x-icon);base64,[A-Za-z0-9+/=\s]+$/i;
const IMAGE_TARGET_SKIP_RE = /^(?:https?:\/\/|data:|\/api\/)/i;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const MARKDOWN_IMAGE_RE = /!\[([^\]]*)\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))((?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'))?)\s*\)/g;
const INLINE_CODE_SPAN_RE = /(`+[^`]*`+)/g;
export type GoalMarkdownImageMode = 'plan' | 'report';
export interface GoalMarkdownImageEntry { alt: string; rawSrc: string; src: string; }
function decodeOrNull(value: string): string | null {
  try { return decodeURIComponent(value); } catch { return null; }
}
function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return /^https?:$/.test(parsed.protocol) && Boolean(parsed.hostname);
  } catch { return false; }
}
/** Rejects `..` path segments (across percent-decoding passes) and control chars. */
function hasUnsafePathSegments(value: string): boolean {
  let probe = value;
  for (let pass = 0; pass < 3; pass++) {
    if (CONTROL_CHAR_RE.test(probe) || probe.split(/[\\/]+/).includes('..')) return true;
    const decoded = decodeOrNull(probe);
    if (decoded === null) return true;
    if (decoded === probe) return false;
    probe = decoded;
  }
  return CONTROL_CHAR_RE.test(probe) || probe.split(/[\\/]+/).includes('..');
}
/** Strips `file:///` (decodes `%20`, `/C:/` -> `C:/`), normalizes `\` to `/`; rejects hosts/NUL/control/bad schemes. */
export function normalizeGoalArtifactPath(rawPath: string): string {
  if (typeof rawPath !== 'string') return '';
  let raw = rawPath.trim();
  if (!raw || CONTROL_CHAR_RE.test(raw)) return '';
  if (/^file:/i.test(raw)) {
    if (!/^file:\/\//i.test(raw)) return '';
    let rest = raw.slice('file://'.length);
    if (!rest.startsWith('/')) {
      const slash = rest.indexOf('/');
      const host = (slash >= 0 ? rest.slice(0, slash) : rest).toLowerCase();
      if (host !== 'localhost') return '';
      rest = slash >= 0 ? rest.slice(slash) : '';
    }
    const decodedRest = decodeOrNull(rest);
    if (decodedRest === null || CONTROL_CHAR_RE.test(decodedRest)) return '';
    rest = decodedRest;
    raw = /^\/[A-Za-z]:[\\/]/.test(rest) ? rest.slice(1) : rest;
  }
  if (SCHEME_RE.test(raw) && !WINDOWS_DRIVE_RE.test(raw)) return '';
  return raw.replace(/\\/g, '/').trim();
}
/** Allows Goal artifact/report-asset/local-image, http(s) and safe raster data URIs; blocks `..` and bad schemes. */
export function isSafeGoalArtifactUrl(url: string, goalId?: string): boolean {
  if (typeof url !== 'string') return false;
  const candidate = url.trim();
  if (!candidate || CONTROL_CHAR_RE.test(candidate)) return false;
  if (HTTP_RE.test(candidate)) return isValidHttpUrl(candidate);
  if (/^data:/i.test(candidate)) return DATA_IMAGE_RE.test(candidate);
  if (SCHEME_RE.test(candidate) || candidate.startsWith('//') || !candidate.startsWith('/api/')) return false;
  let parsed: URL;
  try { parsed = new URL(candidate, 'http://goal-artifact.local'); } catch { return false; }
  if (parsed.origin !== 'http://goal-artifact.local') return false;
  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments[0] !== 'api') return false;
  if (segments[1] === 'local-image') {
    const rawPath = segments.length === 2 ? parsed.searchParams.get('path') : null;
    return rawPath ? !hasUnsafePathSegments(rawPath) : false;
  }
  if (segments[1] !== 'goals' || !segments[2]) return false;
  const isArtifact = segments.length === 4 && segments[3] === 'artifact';
  const isReportAsset = segments.length === 5 && segments[3] === 'report' && segments[4] === 'asset';
  if (!isArtifact && !isReportAsset) return false;
  if (goalId !== undefined && decodeOrNull(segments[2]) !== goalId) return false;
  const rawPath = parsed.searchParams.get('path');
  return rawPath ? !hasUnsafePathSegments(rawPath) : false;
}
/** Builds `/api/goals/:id/artifact?path=...` for any local path. */
export function buildGoalArtifactUrl(goalId: string, rawPath: string): string {
  if (!goalId || typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return '';
  if (HTTP_RE.test(trimmed)) return isValidHttpUrl(trimmed) ? trimmed : '';
  if (/^data:/i.test(trimmed)) return DATA_IMAGE_RE.test(trimmed) ? trimmed : '';
  if (trimmed.startsWith('/api/')) return isSafeGoalArtifactUrl(trimmed) ? trimmed : '';
  if (trimmed.startsWith('//')) return '';
  const normalized = normalizeGoalArtifactPath(trimmed);
  if (!normalized || hasUnsafePathSegments(normalized)) return '';
  return `/api/goals/${encodeURIComponent(goalId)}/artifact?path=${encodeURIComponent(normalized)}`;
}
/** Routes `assets/...` & `reports/assets/...` (nested) to report/asset; other local paths fall back to artifact URL. */
export function buildGoalReportAssetUrl(goalId: string, rawPath: string): string {
  if (!goalId || typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return '';
  if (HTTP_RE.test(trimmed) || /^data:/i.test(trimmed) || trimmed.startsWith('/api/')) return buildGoalArtifactUrl(goalId, trimmed);
  const normalized = normalizeGoalArtifactPath(trimmed);
  if (!normalized || hasUnsafePathSegments(normalized)) return '';
  const isAbsolute = normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized) || normalized.startsWith('//');
  if (!isAbsolute) {
    let rel = normalized;
    while (rel.startsWith('./')) rel = rel.slice(2);
    const match = /^(?:reports\/)?assets\/(.+)$/.exec(rel);
    if (match?.[1]?.replace(/\/+$/, '')) {
      const canonical = match[0].replace(/^reports\//, '');
      return `/api/goals/${encodeURIComponent(goalId)}/report/asset?path=${encodeURIComponent(canonical)}`;
    }
  }
  return buildGoalArtifactUrl(goalId, trimmed);
}
function resolveImageTarget(goalId: string, target: string, mode: GoalMarkdownImageMode): { skip: boolean; src: string } {
  const trimmed = target.trim();
  if (!trimmed) return { skip: true, src: '' };
  if (IMAGE_TARGET_SKIP_RE.test(trimmed)) return { skip: true, src: trimmed };
  const src = mode === 'report' ? buildGoalReportAssetUrl(goalId, trimmed) : buildGoalArtifactUrl(goalId, trimmed);
  return { skip: false, src };
}
function rewriteImageMatches(text: string, goalId: string, mode: GoalMarkdownImageMode): string {
  if (!text.includes('![')) return text;
  return text.replace(MARKDOWN_IMAGE_RE, (match: string, alt: string, angle?: string, plain?: string, title?: string) => {
    const target = (angle ?? plain ?? '').trim();
    if (!target) return match;
    const { skip, src } = resolveImageTarget(goalId, target, mode);
    return skip || !src ? match : `![${alt}](${src}${title ?? ''})`;
  });
}
function mapMarkdownLines(markdown: string, replacer: (line: string) => string): string {
  let inFence: { marker: string; length: number } | null = null;
  let changed = false;
  const lines = markdown.split('\n').map((rawLine) => {
    const hasCr = rawLine.endsWith('\r');
    const line = hasCr ? rawLine.slice(0, -1) : rawLine;
    if (inFence) {
      const closing = FENCE_CLOSE_RE.exec(line);
      if (closing && closing[1][0] === inFence.marker && closing[1].length >= inFence.length) inFence = null;
      return rawLine;
    }
    const opening = FENCE_OPEN_RE.exec(line);
    if (opening) { inFence = { marker: opening[1][0], length: opening[1].length }; return rawLine; }
    if (!line.includes('![')) return rawLine;
    const next = replacer(line);
    if (next !== line) changed = true;
    return hasCr ? `${next}\r` : next;
  });
  return changed ? lines.join('\n') : markdown;
}
/** Rewrites Markdown `![alt](src)` targets to safe `/api/goals/...` URLs. */
export function rewriteGoalMarkdownImages(markdown: string, goalId: string, mode: GoalMarkdownImageMode = 'plan'): string {
  if (!markdown || !goalId || !markdown.includes('![')) return markdown;
  return mapMarkdownLines(markdown, (line) =>
    line.split(INLINE_CODE_SPAN_RE)
      .map((segment, index) => (index % 2 === 1 ? segment : rewriteImageMatches(segment, goalId, mode)))
      .join(''),
  );
}
/** Extracts Markdown images outside code fences and inline code spans, in order. */
export function extractMarkdownImageEntries(markdown: string, goalId: string, mode: GoalMarkdownImageMode = 'plan'): GoalMarkdownImageEntry[] {
  const entries: GoalMarkdownImageEntry[] = [];
  if (!markdown || !goalId || !markdown.includes('![')) return entries;
  mapMarkdownLines(markdown, (line) => {
    const segments = line.split(INLINE_CODE_SPAN_RE);
    for (let index = 0; index < segments.length; index += 2) {
      if (!segments[index].includes('![')) continue;
      for (const match of segments[index].matchAll(new RegExp(MARKDOWN_IMAGE_RE.source, 'g'))) {
        const rawSrc = (match[2] ?? match[3] ?? '').trim();
        if (!rawSrc) continue;
        const { skip, src } = resolveImageTarget(goalId, rawSrc, mode);
        const resolved = skip ? rawSrc : src;
        if (resolved) entries.push({ alt: match[1] ?? '', rawSrc, src: resolved });
      }
    }
    return line;
  });
  return entries;
}
