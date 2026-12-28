import fs from 'node:fs';
import path from 'node:path';

/** Result of best-effort project metadata extraction from on-disk files. */
export interface ExtractedProjectSummary {
  summary: string | null;
  aliases: string[];
}

const SUMMARY_MAX_LEN = 120;

/** Collapse whitespace and clamp to a concise single-line intro. */
function toConcise(text: string, maxLen = SUMMARY_MAX_LEN): string | null {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (!collapsed) return null;
  return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 1)}…` : collapsed;
}

/**
 * Extract the first non-empty paragraph from a Markdown/plain file. Headings
 * (`#...`), fenced code blocks, badges and HTML are skipped so the summary is
 * human-readable prose rather than a title or image link.
 */
function firstParagraph(filePath: string): string | null {
  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }

  let inFence = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (!line) continue;
    if (line.startsWith('#')) continue;
    if (line.startsWith('<') || line.startsWith('[![') || line.startsWith('![')) continue;
    if (/^\[!\[.*\]\(.*\)\]\(.*\)$/.test(line)) continue;
    return line;
  }
  return null;
}

/**
 * Best-effort extraction of a lightweight project summary and aliases.
 *
 * Sources, in priority order: `package.json` (description / name), `README.md`
 * first non-empty paragraph, then `AGENTS.md` first paragraph. Directory name
 * and package name are always collected as aliases. Never throws: missing or
 * unreadable files simply yield `null` / no alias.
 */
export function extractProjectSummary(repoPath: string): ExtractedProjectSummary {
  const aliases = new Set<string>();
  let summary: string | null = null;

  const resolved = (() => {
    try {
      return path.resolve(repoPath);
    } catch {
      return repoPath;
    }
  })();

  const dirName = path.basename(resolved);
  if (dirName && dirName !== '.' && dirName !== path.sep) aliases.add(dirName);

  // package.json: description is the most precise source, name is an alias.
  try {
    const pkgPath = path.join(resolved, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        name?: unknown;
        description?: unknown;
      };
      if (typeof pkg.name === 'string' && pkg.name.trim()) aliases.add(pkg.name.trim());
      if (typeof pkg.description === 'string' && pkg.description.trim()) {
        summary = toConcise(pkg.description);
      }
    }
  } catch {
    // Ignore malformed package.json / permission errors.
  }

  if (!summary) {
    const readme = firstParagraph(path.join(resolved, 'README.md'));
    if (readme) summary = toConcise(readme);
  }

  if (!summary) {
    const agents = firstParagraph(path.join(resolved, 'AGENTS.md'));
    if (agents) summary = toConcise(agents);
  }

  return { summary, aliases: [...aliases] };
}
