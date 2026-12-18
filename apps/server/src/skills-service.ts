import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  SkillExternalSourceInfo,
  SkillExternalSources,
  SkillOrigin,
  SkillRecord,
  SkillScope,
} from '@super-agent/protocol';

/**
 * Platform-hosted skill helpers (pure Node, zero new dependencies).
 *
 * These utilities own skill id normalization, `SKILL.md` parsing, auxiliary
 * file discovery and safe on-demand reads. They never depend on a host skill
 * directory: storage lives in the platform DB, and auxiliary files are only
 * reachable through the boundary-checked `readSkillSafeFile`.
 */

const MAX_ID_LENGTH = 64;
const MAX_SCAN_FILES = 100;
const MAX_AUX_FILE_BYTES = 512 * 1024;
const MAX_READ_BYTES = 64 * 1024;
const SKIP_DIR_NAMES = new Set(['node_modules', 'dist']);

/** Normalize an arbitrary string into a valid skill id slug. */
export function normalizeSkillId(raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const trimmed = slug.slice(0, MAX_ID_LENGTH).replace(/-+$/g, '');
  if (!trimmed) {
    throw new Error('无法生成有效的技能 ID：名称需至少包含一个字母或数字');
  }
  return trimmed;
}

/** Strip surrounding single/double quotes from a scalar frontmatter value. */
function unquoteScalar(value: string): string {
  const v = value.trim();
  if (v.length >= 2) {
    const first = v[0];
    const last = v[v.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return v.slice(1, -1);
    }
  }
  return v;
}

/**
 * Minimal frontmatter reader: extracts top-level `name` / `description` /
 * `scope` and supports quoted or bare scalars plus simple block (`|`) / folded
 * (`>`) and indented continuation lines. Unknown or invalid `scope` values are
 * ignored rather than failing the whole skill.
 */
function parseFrontmatterFields(frontmatter: string): {
  name?: string;
  description?: string;
  scope?: SkillScope;
} {
  const lines = frontmatter.split(/\r?\n/);
  const result: { name?: string; description?: string; scope?: SkillScope } = {};
  let i = 0;
  while (i < lines.length) {
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(lines[i]);
    if (!match) {
      i += 1;
      continue;
    }
    const key = match[1];
    let value = match[2].trim();
    i += 1;

    if (key !== 'name' && key !== 'description' && key !== 'scope') continue;

    if (value === '' || /^[>|][+-]?$/.test(value)) {
      const folded = !value.startsWith('|');
      const collected: string[] = [];
      while (i < lines.length) {
        const next = lines[i];
        if (next.trim() === '') {
          collected.push('');
          i += 1;
          continue;
        }
        if (!/^\s+/.test(next)) break;
        collected.push(next.trim());
        i += 1;
      }
      value = folded
        ? collected
            .filter((line) => line !== '')
            .join(' ')
            .trim()
        : collected.join('\n').trim();
    } else {
      value = unquoteScalar(value);
    }

    if (key === 'scope') {
      if (value === 'all' || value === 'commander' || value === 'operator') {
        result.scope = value;
      }
      continue;
    }
    result[key] = value;
  }
  return result;
}

/**
 * Parse an optional YAML frontmatter block followed by the markdown body.
 * Returns the extracted `name` / `description` / `scope` and the body with
 * frontmatter removed (so `read_skill` can surface the full guide text).
 */
export function parseSkillMarkdown(rawMarkdown: string): {
  name?: string;
  description?: string;
  scope?: SkillScope;
  body: string;
} {
  const raw = rawMarkdown.replace(/^\uFEFF/, '');
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(raw);
  if (!fmMatch) {
    return { body: raw };
  }
  const fields = parseFrontmatterFields(fmMatch[1]);
  return {
    name: fields.name,
    description: fields.description,
    scope: fields.scope,
    body: raw.slice(fmMatch[0].length),
  };
}

/**
 * Recursively list auxiliary files under `sourceDir`, returning POSIX-style
 * relative paths sorted lexicographically. Skips hidden dot entries (`.git`
 * included), `node_modules` / `dist`, symlinks, the root `SKILL.md`, and files
 * larger than 512KB. Caps the result at 100 files.
 */
export function scanSkillAuxFiles(sourceDir: string): string[] {
  const root = path.resolve(sourceDir);
  const out: string[] = [];

  const walk = (dir: string, relPrefix: string): void => {
    if (out.length >= MAX_SCAN_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= MAX_SCAN_FILES) return;
      const name = entry.name;
      // Hidden dot files/dirs (covers `.git`), plus explicit build/dep dirs.
      if (name.startsWith('.')) continue;
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(dir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(name)) continue;
        walk(abs, rel);
      } else if (entry.isFile()) {
        if (!relPrefix && name.toLowerCase() === 'skill.md') continue;
        try {
          if (fs.statSync(abs).size > MAX_AUX_FILE_BYTES) continue;
        } catch {
          continue;
        }
        out.push(rel);
      }
    }
  };

  walk(root, '');
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Locate the root `SKILL.md`, preferring the canonical uppercase name. */
function findSkillFile(dir: string): string | null {
  const exact = path.join(dir, 'SKILL.md');
  try {
    if (fs.statSync(exact).isFile()) return exact;
  } catch {
    // fall through to case-insensitive scan
  }
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return null;
  }
  for (const name of entries) {
    if (name.toLowerCase() !== 'skill.md') continue;
    const candidate = path.join(dir, name);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // ignore unreadable candidates
    }
  }
  return null;
}

/** Derive a short description from the first non-heading, non-empty paragraph. */
function deriveDescription(content: string): string {
  const lines = content.split(/\r?\n/);
  const parts: string[] = [];
  let started = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (started) break;
      continue;
    }
    if (trimmed.startsWith('#')) {
      if (started) break;
      continue;
    }
    started = true;
    parts.push(trimmed);
  }
  return parts.join(' ').trim().slice(0, 200);
}

/**
 * Import a skill from a local directory containing `SKILL.md` (case-insensitive
 * fallback `skill.md`). Name falls back to the directory name, description to
 * the first body paragraph, and id to a slug of the name.
 */
export function importSkillFromDirectory(dirPath: string): {
  id: string;
  name: string;
  description: string;
  content: string;
  scope?: SkillScope;
  sourceDir: string;
  files: string[];
} {
  const absDir = path.resolve(dirPath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absDir);
  } catch {
    throw new Error(`技能目录不存在：${dirPath}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`路径不是目录：${dirPath}`);
  }

  const skillFile = findSkillFile(absDir);
  if (!skillFile) {
    throw new Error(`目录中缺少 SKILL.md：${dirPath}`);
  }

  const raw = fs.readFileSync(skillFile, 'utf8');
  const parsed = parseSkillMarkdown(raw);
  const dirName = path.basename(absDir);
  const name = parsed.name?.trim() || dirName;
  const content = parsed.body;
  const description = parsed.description?.trim() || deriveDescription(content);
  const id = normalizeSkillId(name || dirName);
  const files = scanSkillAuxFiles(absDir);

  return { id, name, description, content, scope: parsed.scope, sourceDir: absDir, files };
}

/** Append a concise auxiliary-file manifest so the model knows what it can read. */
function withAuxFileManifest(skill: SkillRecord, text: string): string {
  if (skill.files.length === 0) return text;
  const list = skill.files.map((file) => `- ${file}`).join('\n');
  return `${text}\n\n---\n可按需用 read_skill(name, file) 读取的附属文件：\n${list}`;
}

/**
 * Read the freshest `SKILL.md` body straight from `skill.sourceDir`.
 *
 * Folder-as-source-of-truth means an edit on disk must be visible immediately,
 * without any explicit "rescan" round-trip, so the DB copy is only a fallback
 * for records whose source directory is gone or unreadable.
 */
function readLiveSkillBody(skill: SkillRecord): string {
  const sourceDir = skill.sourceDir?.trim();
  if (!sourceDir) return skill.content;
  let skillFile: string | null;
  try {
    skillFile = findSkillFile(sourceDir);
  } catch {
    return skill.content;
  }
  if (!skillFile) return skill.content;
  try {
    const parsed = parseSkillMarkdown(fs.readFileSync(skillFile, 'utf8'));
    return parsed.body.trim() ? parsed.body : skill.content;
  } catch {
    return skill.content;
  }
}

/** Pref shape persisted by the DB for a single directory-backed skill. */
export type SkillPref = { enabled?: boolean; scope?: SkillScope };

/** Timestamp helper: prefer the real file birth/mtime, fall back to dir stats. */
function isoStamp(ms: number, fallback: number): string {
  const value = Number.isFinite(ms) && ms > 0 ? ms : fallback;
  return new Date(value).toISOString();
}

/**
 * Enumerate one skills root as live skill records.
 *
 * Every direct child directory containing a SKILL.md (case-insensitive) is a
 * skill: dropping a folder in adds it, editing SKILL.md refreshes it and
 * deleting the folder removes it. No database round-trip is involved — the DB
 * only stores lightweight enabled / scope preferences merged in here.
 *
 * Missing/unreadable root yields []. Hidden dot directories (.git), plain
 * files and symlink-escaping entries are skipped; legitimate symlinked
 * directories are followed so users can link an existing skill folder.
 */
function scanSkillRoot(
  root: string,
  opts: {
    origin: SkillOrigin;
    readOnly: boolean;
    prefs: Record<string, SkillPref>;
    forceEnabled?: boolean;
  },
): SkillRecord[] {
  let absRoot: string;
  let entries: fs.Dirent[];
  try {
    absRoot = path.resolve(root);
    if (!fs.statSync(absRoot).isDirectory()) return [];
    entries = fs.readdirSync(absRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const byId = new Map<string, SkillRecord>();
  const ordered = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const entry of ordered) {
    if (entry.name.startsWith('.')) continue;
    const absDir = path.join(absRoot, entry.name);
    let dirStat: fs.Stats;
    try {
      // statSync (not lstatSync) intentionally follows symlinked dirs.
      dirStat = fs.statSync(absDir);
    } catch {
      continue;
    }
    if (!dirStat.isDirectory()) continue;

    let imported: ReturnType<typeof importSkillFromDirectory>;
    try {
      imported = importSkillFromDirectory(absDir);
    } catch {
      // Directories without a readable SKILL.md are simply not skills.
      continue;
    }
    // First directory (lexicographic) wins on normalized-id collisions.
    if (byId.has(imported.id)) continue;

    const skillFile = findSkillFile(absDir);
    let fileStat: fs.Stats | null = null;
    if (skillFile) {
      try {
        fileStat = fs.statSync(skillFile);
      } catch {
        fileStat = null;
      }
    }
    const createdAt = isoStamp(fileStat?.birthtimeMs ?? 0, dirStat.birthtimeMs);
    const updatedAt = isoStamp(fileStat?.mtimeMs ?? 0, dirStat.mtimeMs);
    const pref = opts.prefs[imported.id] ?? {};

    byId.set(imported.id, {
      id: imported.id,
      name: imported.name,
      description: imported.description,
      content: imported.content,
      sourceDir: imported.sourceDir,
      files: imported.files,
      enabled: opts.forceEnabled ? true : pref.enabled ?? true,
      scope: opts.forceEnabled ? imported.scope ?? 'all' : pref.scope ?? 'all',
      // Deliberately global-only: folder presence is the source of truth.
      projectIds: [],
      origin: opts.origin,
      readOnly: opts.readOnly,
      createdAt,
      updatedAt,
    });
  }

  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * Enumerate the platform-exclusive skills/ directory as live skill records.
 * Records are writable: origin 'platform', readOnly false.
 */
export function scanPlatformSkillsDir(
  skillsDir: string,
  prefs: Record<string, SkillPref> = {},
): SkillRecord[] {
  return scanSkillRoot(skillsDir, { origin: 'platform', readOnly: false, prefs });
}

/**
 * Enumerate bundled platform skills shipped with the app. Records are always
 * builtin/read-only/enabled, their scope comes from SKILL.md only, and DB prefs
 * are intentionally ignored so builtins cannot be disabled or tampered with.
 */
export function scanBundledSkillsDir(bundledDir: string): SkillRecord[] {
  return scanSkillRoot(bundledDir, {
    origin: 'builtin',
    readOnly: true,
    prefs: {},
    forceEnabled: true,
  });
}

/** External host skill directories that can be surfaced read-only. */
export type ExternalSkillSourceKey = 'agents' | 'claude';

export interface ExternalSkillDirs {
  agents: string;
  claude: string;
}

/** Labels / default locations of the two host skill directories. */
export const EXTERNAL_SKILL_SOURCES: ReadonlyArray<{
  key: ExternalSkillSourceKey;
  label: string;
}> = [
  { key: 'agents', label: '~/.agents/skills' },
  { key: 'claude', label: '~/.claude/skills' },
];

/**
 * Resolve the two host skill directories (~/.agents/skills, ~/.claude/skills).
 * Explicit overrides (tests) win, then per-source env vars, then $HOME.
 */
export function resolveExternalSkillDirs(
  overrides: Partial<ExternalSkillDirs> = {},
): ExternalSkillDirs {
  const home = os.homedir();
  const envAgents = process.env.SUPER_AGENT_AGENTS_SKILLS_DIR?.trim();
  const envClaude = process.env.SUPER_AGENT_CLAUDE_SKILLS_DIR?.trim();
  return {
    agents: path.resolve(overrides.agents?.trim() || envAgents || path.join(home, '.agents', 'skills')),
    claude: path.resolve(overrides.claude?.trim() || envClaude || path.join(home, '.claude', 'skills')),
  };
}

/** Scan one external (host) skill directory; records are always read-only. */
export function scanExternalSkillDir(
  dir: string,
  origin: ExternalSkillSourceKey,
  prefs: Record<string, SkillPref> = {},
): SkillRecord[] {
  return scanSkillRoot(dir, { origin, readOnly: true, prefs });
}

export interface SkillScanOptions {
  /** Override bundled builtin skills directory (tests / deployment). */
  bundledSkillsDir?: string;
  /** Toggles for the read-only host skill directories; both default to off. */
  enabledExternal?: Partial<SkillExternalSources>;
  /** Override host skill directories (tests). */
  externalDirs?: Partial<ExternalSkillDirs>;
}

/**
 * Merge bundled builtin skills, the platform skills directory and the
 * (optionally enabled) read-only host skill directories. Priority on
 * normalized-id collisions: builtin > platform > agents > claude — the
 * higher-priority record wins.
 */
export function scanAllSkills(
  skillsDir: string,
  prefs: Record<string, SkillPref> = {},
  options: SkillScanOptions = {},
): SkillRecord[] {
  const byId = new Map<string, SkillRecord>();
  if (options.bundledSkillsDir) {
    for (const skill of scanBundledSkillsDir(options.bundledSkillsDir)) {
      byId.set(skill.id, skill);
    }
  }
  for (const skill of scanPlatformSkillsDir(skillsDir, prefs)) {
    if (byId.has(skill.id)) continue;
    byId.set(skill.id, skill);
  }
  const dirs = resolveExternalSkillDirs(options.externalDirs ?? {});
  for (const { key } of EXTERNAL_SKILL_SOURCES) {
    if (options.enabledExternal?.[key] !== true) continue;
    for (const skill of scanExternalSkillDir(dirs[key], key, prefs)) {
      if (byId.has(skill.id)) continue;
      byId.set(skill.id, skill);
    }
  }
  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * Describe the two host skill directories: location, existence, toggle state and
 * how many skills each directory currently contains (counted regardless of the
 * toggle so the UI can show what enabling would load).
 */
export function listExternalSkillSources(options: {
  enabled: Partial<SkillExternalSources>;
  prefs?: Record<string, SkillPref>;
  externalDirs?: Partial<ExternalSkillDirs>;
}): SkillExternalSourceInfo[] {
  const dirs = resolveExternalSkillDirs(options.externalDirs ?? {});
  const prefs = options.prefs ?? {};
  return EXTERNAL_SKILL_SOURCES.map(({ key, label }) => {
    const dir = dirs[key];
    let exists = false;
    try {
      exists = fs.statSync(dir).isDirectory();
    } catch {
      exists = false;
    }
    return {
      key,
      label,
      dir,
      exists,
      enabled: options.enabled[key] === true,
      skillCount: exists ? scanExternalSkillDir(dir, key, prefs).length : 0,
    };
  });
}

/** Frontmatter block of a `SKILL.md`, including delimiters; `''` when absent. */
function splitFrontmatter(raw: string): { frontmatter: string; body: string } {
  const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
  const text = bom ? raw.slice(1) : raw;
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match) return { frontmatter: bom, body: text };
  return { frontmatter: `${bom}${match[0]}`, body: text.slice(match[0].length) };
}

/**
 * Rewrite an existing skill folder's `SKILL.md` body while preserving its
 * frontmatter verbatim (users often keep extra keys such as `license`).
 * Returns `false` when the directory has no readable `SKILL.md`.
 */
export function writeSkillMarkdownBody(sourceDir: string, content: string): boolean {
  const skillFile = findSkillFile(sourceDir);
  if (!skillFile) return false;
  try {
    const { frontmatter } = splitFrontmatter(fs.readFileSync(skillFile, 'utf8'));
    const body = content.endsWith('\n') ? content : `${content}\n`;
    fs.writeFileSync(skillFile, `${frontmatter}${body}`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** Quote a scalar for a minimal YAML frontmatter line. */
function quoteScalar(value: string): string {
  const single = value.replace(/\r?\n/g, ' ').trim().replace(/"/g, '\\"');
  return `"${single}"`;
}

/**
 * Create `<skillsDir>/<id>/SKILL.md` for a hand-written (sourceDir-less) skill
 * so that "folder present" stays the single source of truth even for skills
 * authored in the platform UI. Never overwrites an existing folder and refuses
 * non-slug ids (path traversal guard). Returns the created directory or `null`.
 */
export function materializeSkillFolder(
  skillsDir: string,
  skill: { id: string; name: string; description: string; content: string },
): string | null {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(skill.id)) return null;
  try {
    const root = path.resolve(skillsDir);
    const dir = path.join(root, skill.id);
    if (fs.existsSync(dir)) return null;
    fs.mkdirSync(dir, { recursive: true });
    const frontmatter = ['---', `name: ${quoteScalar(skill.name || skill.id)}`];
    const description = (skill.description ?? '').trim();
    if (description) frontmatter.push(`description: ${quoteScalar(description)}`);
    frontmatter.push('---', '');
    const body = skill.content.endsWith('\n') ? skill.content : `${skill.content}\n`;
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `${frontmatter.join('\n')}${body}`, 'utf8');
    return dir;
  } catch {
    return null;
  }
}

/**
 * Safely read a skill's full body or an auxiliary file.
 *
 * Auxiliary reads require a valid `sourceDir` and are hard-confined to it via
 * `realpath` prefix checks, so absolute paths, `..` traversal and symlink
 * escapes are all rejected. Reads are capped at 64KB and obvious binaries
 * (NUL byte within the first 512 bytes) are refused.
 */
export function readSkillSafeFile(
  skill: SkillRecord,
  relativeFile?: string,
): { ok: true; text: string } | { ok: false; error: string } {
  const rel = relativeFile?.trim();
  if (!rel) {
    return { ok: true, text: withAuxFileManifest(skill, readLiveSkillBody(skill)) };
  }

  if (!skill.sourceDir) {
    return { ok: false, error: `技能「${skill.id}」为纯手写技能，没有可读取的附属文件目录。` };
  }

  let realRoot: string;
  try {
    realRoot = fs.realpathSync(skill.sourceDir);
    if (!fs.statSync(realRoot).isDirectory()) {
      return { ok: false, error: `技能源目录无效：${skill.sourceDir}` };
    }
  } catch {
    return { ok: false, error: `技能源目录不存在或不可访问：${skill.sourceDir}` };
  }

  if (path.isAbsolute(rel)) {
    return { ok: false, error: '禁止使用绝对路径读取技能文件。' };
  }

  let realTarget: string;
  try {
    realTarget = fs.realpathSync(path.resolve(realRoot, rel));
  } catch {
    return { ok: false, error: `技能文件不存在：${rel}` };
  }

  const relPath = path.relative(realRoot, realTarget);
  if (relPath.startsWith('..') || path.isAbsolute(relPath)) {
    return { ok: false, error: '检测到越界的文件路径，已拒绝读取。' };
  }

  let st: fs.Stats;
  try {
    st = fs.statSync(realTarget);
  } catch {
    return { ok: false, error: `技能文件不存在：${rel}` };
  }
  if (!st.isFile()) {
    return { ok: false, error: `目标不是文件：${rel}` };
  }

  let buffer: Buffer;
  try {
    buffer = fs.readFileSync(realTarget);
  } catch (err) {
    return { ok: false, error: `读取失败：${err instanceof Error ? err.message : String(err)}` };
  }

  if (buffer.subarray(0, 512).includes(0)) {
    return { ok: false, error: `拒绝读取二进制文件：${rel}` };
  }

  let text = buffer.toString('utf8');
  if (buffer.length > MAX_READ_BYTES) {
    text = `${buffer.subarray(0, MAX_READ_BYTES).toString('utf8')}\n\n[内容已截断，仅显示前 64KB]`;
  }
  return { ok: true, text };
}

/**
 * Build the progressive-disclosure index injected into a session system append.
 * Empty input yields `''` (zero token cost); otherwise a compact
 * `<platform_skills>` block telling the model to call `read_skill` on demand.
 *
 * When `skillsDir` is known the block also pins the Super Agent exclusive skill
 * install directory, so models never install a new skill only into
 * `~/.agents/skills` or `~/.claude/skills` (read-only external sources here).
 */
export function formatPlatformSkillsPrompt(
  skills: SkillRecord[],
  options: { skillsDir?: string } = {},
): string {
  if (skills.length === 0) return '';
  const lines = skills.map((skill) => {
    const base =
      skill.name && skill.name !== skill.id
        ? `- \`${skill.id}\` (${skill.name}): ${skill.description}`
        : `- \`${skill.id}\`: ${skill.description}`;
    if (skill.origin === 'builtin') return `${base} [平台内置]`;
    if (!skill.readOnly) return base;
    const origin = skill.origin === 'claude' ? '~/.claude/skills' : '~/.agents/skills';
    return `${base} [只读外部技能，来自 ${origin}]`;
  });
  const skillsDir = options.skillsDir?.trim();
  const installRule = [
    `Super Agent 专属技能安装目录：${skillsDir || '<skillsDir>'}。`,
    '当用户要求创建、新增或安装 Skill 时，必须安装到 Super Agent 专属技能目录 ' +
      (skillsDir ? `\`${skillsDir}/<skill-name>/SKILL.md\`` : '`<skillsDir>/<skill-name>/SKILL.md`') +
      '（平台按其文件夹自动发现）；禁止仅安装到 ~/.agents/skills 或 ~/.claude/skills —— 这两处是只读外部技能源，平台侧不可写。',
  ].join('');
  return [
    '<platform_skills>',
    '以下技能由 Super Agent 平台独立托管。当任务匹配某技能适用场景时，必须先调用 `read_skill` 按技能名读取完整指南再执行，不要凭空猜测。',
    installRule,
    ...lines,
    '</platform_skills>',
  ].join('\n');
}
