import { spawn } from 'node:child_process';
import fs from 'node:fs';
import type { Dirent, Stats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DiffFile, DiffLine } from '@super-agent/protocol';

export const DEFAULT_SHADOW_MAX_FILE_BYTES = 10 * 1024 * 1024;

const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

const DEFAULT_SKIP_DIRS = [
  'node_modules',
  '.git',
  '.venv',
  'venv',
  'dist',
  'build',
  '.next',
  '.super-agent',
  '__pycache__',
  '.cache',
] as const;

export interface ShadowGitOptions {
  shadowGitDir: string;
  workspacePath: string;
  maxFileBytes?: number;
  extraSkipDirs?: string[];
}

export interface ShadowSnapshotResult {
  commitSha: string;
  skippedLargeFiles: string[];
  createdAt: string;
}

interface ShadowContext {
  workspaceNative: string;
  workspaceGit: string;
  shadowNative: string;
  shadowGit: string;
  maxFileBytes: number;
  skipDirNames: Set<string>;
  skipDirPrefixes: string[];
  excludeContent: string;
  baseArgs: string[];
  baseEnv: NodeJS.ProcessEnv;
}

interface GitRunOptions {
  env?: NodeJS.ProcessEnv;
  input?: string | Buffer;
  cwd?: string;
}

interface GitResult {
  stdout: Buffer;
  stderr: Buffer;
  code: number;
}

interface TempIndex {
  dir: string;
  indexPath: string;
  env: NodeJS.ProcessEnv;
  cleanup: () => Promise<void>;
}

interface ScannedWorkspace {
  files: string[];
  skippedLargeFiles: string[];
}

const GIT_CONTROL_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
];

function normalizeInputPath(input: string): string {
  let resolved = path.resolve(input);
  if (resolved.startsWith('\\\\?\\UNC\\')) resolved = `\\\\${resolved.slice(8)}`;
  else if (resolved.startsWith('\\\\?\\')) resolved = resolved.slice(4);
  return resolved;
}

function toGitPath(input: string): string {
  return normalizeInputPath(input).replace(/\\/g, '/');
}

function stripGitEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source };
  for (const key of GIT_CONTROL_ENV_KEYS) delete env[key];
  return env;
}

function resolveMaxFileBytes(value: number | undefined): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.floor(value);
  return DEFAULT_SHADOW_MAX_FILE_BYTES;
}

function escapeExcludePattern(value: string): string {
  let escaped = value.replace(/[*?\[\]\\]/g, '\\$&');
  if (escaped.startsWith('#') || escaped.startsWith('!')) escaped = `\\${escaped}`;
  return escaped;
}

function normalizeSkipDir(raw: string): { kind: 'name' | 'prefix'; value: string } | null {
  let cleaned = raw.trim().replace(/\\/g, '/');
  while (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
  cleaned = cleaned.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!cleaned) return null;
  return cleaned.includes('/') ? { kind: 'prefix', value: cleaned } : { kind: 'name', value: cleaned };
}

function buildSkipRules(extraSkipDirs?: string[]): {
  dirNames: Set<string>;
  dirPrefixes: string[];
  excludeContent: string;
} {
  const dirNames = new Set<string>(DEFAULT_SKIP_DIRS);
  const dirPrefixes: string[] = [];
  const excludeLines = [
    '# Managed by Super Agent shadow-git; never written into the user workspace.',
    ...DEFAULT_SKIP_DIRS.map((dir) => `${dir}/`),
  ];

  for (const raw of extraSkipDirs ?? []) {
    const normalized = normalizeSkipDir(raw);
    if (!normalized) continue;
    if (normalized.kind === 'name') {
      if (dirNames.has(normalized.value)) continue;
      dirNames.add(normalized.value);
      excludeLines.push(`${escapeExcludePattern(normalized.value)}/`);
    } else {
      if (dirPrefixes.includes(normalized.value)) continue;
      dirPrefixes.push(normalized.value);
      excludeLines.push(`/${escapeExcludePattern(normalized.value)}/`);
    }
  }

  return { dirNames, dirPrefixes, excludeContent: `${excludeLines.join('\n')}\n` };
}

function isSkippedDir(relDir: string, basename: string, ctx: ShadowContext): boolean {
  if (ctx.skipDirNames.has(basename)) return true;
  return ctx.skipDirPrefixes.some((prefix) => relDir === prefix || relDir.startsWith(`${prefix}/`));
}

async function createContext(opts: ShadowGitOptions): Promise<ShadowContext> {
  const workspaceNative = normalizeInputPath(opts.workspacePath);
  const shadowNative = normalizeInputPath(opts.shadowGitDir);

  let workspaceStat: Stats;
  try {
    workspaceStat = await fs.promises.stat(workspaceNative);
  } catch {
    throw new Error(`shadow-git: workspacePath does not exist: ${workspaceNative}`);
  }
  if (!workspaceStat.isDirectory()) {
    throw new Error(`shadow-git: workspacePath is not a directory: ${workspaceNative}`);
  }

  const relShadow = path.relative(workspaceNative, shadowNative);
  if (
    relShadow === '' ||
    (relShadow !== '..' && !relShadow.startsWith(`..${path.sep}`) && !path.isAbsolute(relShadow))
  ) {
    throw new Error('shadow-git: shadowGitDir must not be inside workspacePath');
  }

  const workspaceGit = workspaceNative.replace(/\\/g, '/');
  const shadowGit = shadowNative.replace(/\\/g, '/');
  const skip = buildSkipRules(opts.extraSkipDirs);

  const baseEnv = stripGitEnv(process.env);
  baseEnv.GIT_DIR = shadowGit;
  baseEnv.GIT_WORK_TREE = workspaceGit;
  baseEnv.GIT_TERMINAL_PROMPT = '0';

  const baseArgs = [
    '--no-pager',
    `--git-dir=${shadowGit}`,
    `--work-tree=${workspaceGit}`,
    '-c',
    'core.longpaths=true',
    '-c',
    'core.autocrlf=false',
    '-c',
    'core.quotepath=false',
    '-c',
    'gc.auto=0',
    '-c',
    'commit.gpgsign=false',
  ];

  return {
    workspaceNative,
    workspaceGit,
    shadowNative,
    shadowGit,
    maxFileBytes: resolveMaxFileBytes(opts.maxFileBytes),
    skipDirNames: skip.dirNames,
    skipDirPrefixes: skip.dirPrefixes,
    excludeContent: skip.excludeContent,
    baseArgs,
    baseEnv,
  };
}

function runGitProcess(args: string[], options: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  input?: string | Buffer;
}): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd: options.cwd,
      env: options.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.stdin?.on('error', () => {});
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
        code: code ?? 1,
      });
    });
    if (options.input !== undefined) child.stdin?.end(options.input);
    else child.stdin?.end();
  });
}

function spawnGit(ctx: ShadowContext, args: string[], options: GitRunOptions = {}): Promise<GitResult> {
  return runGitProcess([...ctx.baseArgs, ...args], {
    cwd: options.cwd ?? ctx.workspaceNative,
    env: options.env ?? ctx.baseEnv,
    input: options.input,
  });
}

async function runGit(ctx: ShadowContext, args: string[], options: GitRunOptions = {}): Promise<string> {
  const result = await spawnGit(ctx, args, options);
  if (result.code !== 0) {
    const stderr = result.stderr.toString('utf8').trim();
    const stdout = result.stdout.toString('utf8').trim();
    throw new Error(
      `shadow-git: git ${args.find((arg) => !arg.startsWith('-')) ?? ''} failed (exit ${result.code}): ${stderr || stdout || 'unknown error'}`,
    );
  }
  return result.stdout.toString('utf8');
}

function isRepoInitialized(shadowNative: string): boolean {
  return (
    fs.existsSync(path.join(shadowNative, 'HEAD')) &&
    fs.existsSync(path.join(shadowNative, 'objects'))
  );
}

async function initBareRepo(ctx: ShadowContext): Promise<void> {
  await fs.promises.mkdir(ctx.shadowNative, { recursive: true });
  const env = stripGitEnv(process.env);
  const result = await runGitProcess(['init', '--bare', '--quiet', ctx.shadowGit], {
    cwd: ctx.shadowNative,
    env,
  });
  if (result.code !== 0) {
    const stderr = result.stderr.toString('utf8').trim();
    throw new Error(`shadow-git: git init --bare failed (exit ${result.code}): ${stderr || 'unknown error'}`);
  }
}

async function ensureShadowRepoFiles(ctx: ShadowContext): Promise<void> {
  const configPath = path.join(ctx.shadowNative, 'config');
  let configText = '';
  try {
    configText = await fs.promises.readFile(configPath, 'utf8');
  } catch {
    configText = '';
  }

  const isManaged =
    /\[\s*superagent\s*\]/i.test(configText) && /shadowmanaged\s*=\s*true/i.test(configText);

  if (!isManaged) {
    const entries: Array<[string, string]> = [
      ['core.bare', 'false'],
      ['core.worktree', ctx.workspaceGit],
      ['core.longpaths', 'true'],
      ['core.autocrlf', 'false'],
      ['core.quotepath', 'false'],
      ['user.name', 'Super Agent Shadow'],
      ['user.email', 'shadow@super-agent.local'],
      ['gc.auto', '0'],
      ['commit.gpgsign', 'false'],
      ['core.hooksPath', toGitPath(path.join(ctx.shadowNative, 'hooks'))],
    ];
    for (const [key, value] of entries) {
      await runGit(ctx, ['config', '--local', key, value]);
    }
    await runGit(ctx, ['config', '--local', 'superagent.shadowManaged', 'true']);
  } else {
    const expectedLine = `worktree = ${ctx.workspaceGit}`.toLowerCase();
    const hasWorktree = configText
      .split(/\r?\n/)
      .some((line) => line.trim().toLowerCase() === expectedLine);
    if (!hasWorktree) {
      await runGit(ctx, ['config', '--local', 'core.worktree', ctx.workspaceGit]);
    }
  }

  const excludePath = path.join(ctx.shadowNative, 'info', 'exclude');
  let existingExclude = '';
  try {
    existingExclude = await fs.promises.readFile(excludePath, 'utf8');
  } catch {
    existingExclude = '';
  }
  if (existingExclude !== ctx.excludeContent) {
    await fs.promises.mkdir(path.dirname(excludePath), { recursive: true });
    await fs.promises.writeFile(excludePath, ctx.excludeContent, 'utf8');
  }
}

async function readHeadSha(ctx: ShadowContext): Promise<string | null> {
  const result = await spawnGit(ctx, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (result.code !== 0) return null;
  const sha = result.stdout.toString('utf8').trim();
  return sha || null;
}

async function resolveCommitSha(ctx: ShadowContext, ref: string): Promise<string> {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith('-') || /[\0\s]/.test(trimmed)) {
    throw new Error(`shadow-git: invalid snapshot reference: ${ref}`);
  }
  const result = await spawnGit(ctx, ['rev-parse', '--verify', '--quiet', `${trimmed}^{commit}`]);
  if (result.code !== 0) {
    throw new Error(`shadow-git: snapshot not found: ${ref}`);
  }
  const sha = result.stdout.toString('utf8').trim();
  if (!sha) throw new Error(`shadow-git: snapshot not found: ${ref}`);
  return sha;
}

async function ensureRepo(ctx: ShadowContext): Promise<{ initialized: boolean; headSha: string | null }> {
  let initialized = false;
  if (!isRepoInitialized(ctx.shadowNative)) {
    await initBareRepo(ctx);
    initialized = true;
  }
  await ensureShadowRepoFiles(ctx);
  const headSha = await readHeadSha(ctx);
  return { initialized, headSha };
}

async function scanWorkspace(ctx: ShadowContext): Promise<ScannedWorkspace> {
  const files: string[] = [];
  const skippedLargeFiles: string[] = [];

  async function walk(absDir: string, relDir: string): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await fs.promises.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      const absPath = path.join(absDir, entry.name);
      let stats: Stats;
      try {
        stats = await fs.promises.lstat(absPath);
      } catch {
        continue;
      }
      if (stats.isSymbolicLink()) continue;
      if (stats.isDirectory()) {
        if (isSkippedDir(relPath, entry.name, ctx)) continue;
        await walk(absPath, relPath);
        continue;
      }
      if (!stats.isFile()) continue;
      if (stats.size > ctx.maxFileBytes) {
        skippedLargeFiles.push(relPath);
        continue;
      }
      files.push(relPath);
    }
  }

  await walk(ctx.workspaceNative, '');
  files.sort();
  skippedLargeFiles.sort();
  return { files, skippedLargeFiles };
}

async function createTempIndex(ctx: ShadowContext): Promise<TempIndex> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sa-shadow-git-'));
  const indexPath = path.join(dir, 'index');
  const env: NodeJS.ProcessEnv = { ...ctx.baseEnv, GIT_INDEX_FILE: toGitPath(indexPath) };
  return {
    dir,
    indexPath,
    env,
    cleanup: async () => {
      await fs.promises.rm(dir, { recursive: true, force: true });
    },
  };
}

type IndexPrepareMode = 'capture' | 'preserve-skipped';

async function shouldRemoveTrackedPath(
  ctx: ShadowContext,
  relPath: string,
  mode: IndexPrepareMode,
): Promise<boolean> {
  if (mode === 'capture') return true;
  const absPath = resolveWorkspaceRelativePath(ctx.workspaceNative, relPath);
  if (!absPath) return true;
  try {
    const stats = await fs.promises.lstat(absPath);
    return stats.isDirectory();
  } catch {
    return true;
  }
}

async function prepareIndexForWorkspace(
  ctx: ShadowContext,
  temp: TempIndex,
  files: string[],
  baseRef: string | null,
  mode: IndexPrepareMode,
): Promise<void> {
  await runGit(ctx, ['read-tree', baseRef ?? '--empty'], { env: temp.env });

  let tracked: string[] = [];
  if (baseRef) {
    const lsOut = await runGit(ctx, ['ls-files', '-z'], { env: temp.env });
    tracked = lsOut.split('\0').filter(Boolean);
  }

  if (tracked.length > 0) {
    const currentFiles = new Set(files);
    const candidates = tracked.filter((relPath) => !currentFiles.has(relPath));
    const removed: string[] = [];
    for (const relPath of candidates) {
      if (await shouldRemoveTrackedPath(ctx, relPath, mode)) removed.push(relPath);
    }
    if (removed.length > 0) {
      const rmSpecPath = path.join(temp.dir, 'rm-pathspecs');
      await fs.promises.writeFile(rmSpecPath, removed.join('\0'), 'utf8');
      await runGit(
        ctx,
        [
          '--literal-pathspecs',
          'rm',
          '--cached',
          '--force',
          '--ignore-unmatch',
          `--pathspec-from-file=${toGitPath(rmSpecPath)}`,
          '--pathspec-file-nul',
        ],
        { env: temp.env },
      );
    }
  }

  if (files.length > 0) {
    const addSpecPath = path.join(temp.dir, 'add-pathspecs');
    await fs.promises.writeFile(addSpecPath, files.join('\0'), 'utf8');
    await runGit(
      ctx,
      [
        '--literal-pathspecs',
        'add',
        '-f',
        `--pathspec-from-file=${toGitPath(addSpecPath)}`,
        '--pathspec-file-nul',
      ],
      { env: temp.env },
    );
  }
}

async function getCommitCreatedAt(ctx: ShadowContext, commitSha: string): Promise<string> {
  try {
    const raw = (await runGit(ctx, ['show', '-s', '--format=%cI', commitSha])).trim();
    const date = new Date(raw);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  } catch {
    // Fall back to current time when the commit metadata cannot be read.
  }
  return new Date().toISOString();
}

function parseUnifiedDiff(rawDiff: string): DiffFile[] {
  const files: DiffFile[] = [];
  const chunks = rawDiff.split(/^diff --git /m).slice(1);

  for (const chunk of chunks) {
    const linesRaw = chunk.split(/\r?\n/);
    const header = linesRaw[0] ?? '';
    const match = header.match(/^a\/(.+?)\s+b\/(.+)$/);
    const fileName = match ? match[2] : header.trim();

    let kind: 'M' | 'A' | 'D' | 'R' = 'M';
    if (chunk.includes('\nnew file mode ')) kind = 'A';
    else if (chunk.includes('\ndeleted file mode ')) kind = 'D';
    else if (chunk.includes('\nrename from ')) kind = 'R';

    let add = 0;
    let del = 0;
    const lines: DiffLine[] = [];
    let inHunk = false;

    for (const line of linesRaw.slice(1)) {
      if (line.startsWith('@@')) {
        inHunk = true;
        lines.push({ type: 'ctx', content: line });
        continue;
      }
      if (!inHunk) continue;
      if (line.startsWith('+') && !line.startsWith('+++')) {
        add++;
        lines.push({ type: 'add', content: line });
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        del++;
        lines.push({ type: 'del', content: line });
      } else if (line.startsWith(' ')) {
        lines.push({ type: 'ctx', content: line });
      }
    }

    files.push({
      file: fileName,
      kind,
      add,
      del,
      lines: lines.slice(0, 180),
    });
  }

  return files;
}

function isNotFoundError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as { code?: unknown }).code === 'ENOENT',
  );
}

function resolveWorkspaceRelativePath(workspaceNative: string, relPath: string): string | null {
  if (!relPath || relPath.includes('\0')) return null;
  if (path.isAbsolute(relPath) || /^[A-Za-z]:[\\/]/.test(relPath)) return null;
  const absPath = path.resolve(workspaceNative, relPath);
  const relative = path.relative(workspaceNative, absPath);
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return null;
  }
  return absPath;
}

async function inspectRestorePath(
  workspaceNative: string,
  absPath: string,
): Promise<'ok' | 'replace-symlink' | 'blocked'> {
  const relative = path.relative(workspaceNative, absPath);
  const parts = relative.split(path.sep).filter(Boolean);
  let cursor = workspaceNative;
  for (let index = 0; index < parts.length - 1; index++) {
    cursor = path.join(cursor, parts[index]);
    try {
      const stats = await fs.promises.lstat(cursor);
      if (stats.isSymbolicLink() || !stats.isDirectory()) return 'blocked';
    } catch (error) {
      if (isNotFoundError(error)) return 'ok';
      return 'blocked';
    }
  }
  try {
    const stats = await fs.promises.lstat(absPath);
    if (stats.isSymbolicLink()) return 'replace-symlink';
    if (stats.isDirectory()) return 'blocked';
    return 'ok';
  } catch (error) {
    if (isNotFoundError(error)) return 'ok';
    return 'blocked';
  }
}

export async function ensureShadowRepo(
  opts: ShadowGitOptions,
): Promise<{ initialized: boolean; headSha: string | null }> {
  const ctx = await createContext(opts);
  return ensureRepo(ctx);
}

export async function captureShadowSnapshot(
  opts: ShadowGitOptions & { message?: string },
): Promise<ShadowSnapshotResult> {
  const ctx = await createContext(opts);
  await ensureRepo(ctx);
  const scanned = await scanWorkspace(ctx);
  const temp = await createTempIndex(ctx);

  try {
    await prepareIndexForWorkspace(ctx, temp, scanned.files, null, 'capture');
    const treeSha = (await runGit(ctx, ['write-tree'], { env: temp.env })).trim();
    const headSha = await readHeadSha(ctx);

    if (headSha) {
      const headTree = (await runGit(ctx, ['rev-parse', `${headSha}^{tree}`])).trim();
      if (headTree === treeSha) {
        return {
          commitSha: headSha,
          skippedLargeFiles: scanned.skippedLargeFiles,
          createdAt: await getCommitCreatedAt(ctx, headSha),
        };
      }
    }

    const message =
      opts.message && opts.message.trim()
        ? opts.message.trim()
        : `shadow snapshot ${new Date().toISOString()}`;

    await runGit(
      ctx,
      ['commit', '--no-verify', '--no-gpg-sign', '--allow-empty', '-m', message],
      { env: temp.env },
    );

    const commitSha = await readHeadSha(ctx);
    if (!commitSha) {
      throw new Error('shadow-git: commit succeeded but HEAD is missing');
    }
    await runGit(ctx, ['read-tree', 'HEAD']);

    return {
      commitSha,
      skippedLargeFiles: scanned.skippedLargeFiles,
      createdAt: await getCommitCreatedAt(ctx, commitSha),
    };
  } finally {
    await temp.cleanup();
  }
}

export async function computeShadowDiff(
  opts: ShadowGitOptions & { baseSha?: string },
): Promise<{ baseSha: string | null; files: DiffFile[]; skippedLargeFiles: string[] }> {
  const ctx = await createContext(opts);
  await ensureRepo(ctx);
  const scanned = await scanWorkspace(ctx);

  let baseSha: string | null;
  if (opts.baseSha !== undefined && opts.baseSha.trim() !== '') {
    baseSha = await resolveCommitSha(ctx, opts.baseSha);
  } else {
    baseSha = await readHeadSha(ctx);
  }

  const temp = await createTempIndex(ctx);
  try {
    await prepareIndexForWorkspace(ctx, temp, scanned.files, baseSha, 'preserve-skipped');
    const rawDiff = await runGit(
      ctx,
      [
        'diff',
        '--cached',
        baseSha ?? EMPTY_TREE_SHA,
        '--unified=3',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        '--find-renames',
      ],
      { env: temp.env },
    );
    return {
      baseSha,
      files: parseUnifiedDiff(rawDiff),
      skippedLargeFiles: scanned.skippedLargeFiles,
    };
  } finally {
    await temp.cleanup();
  }
}

export async function rollbackShadowToSnapshot(
  opts: ShadowGitOptions & { targetSha: string },
): Promise<{ restoredSha: string; removedUntracked: string[] }> {
  const ctx = await createContext(opts);
  await ensureRepo(ctx);
  const targetSha = await resolveCommitSha(ctx, opts.targetSha);
  const scanned = await scanWorkspace(ctx);

  const tempCurrent = await createTempIndex(ctx);
  const tempTarget = await createTempIndex(ctx);

  try {
    await prepareIndexForWorkspace(
      ctx,
      tempCurrent,
      scanned.files,
      targetSha,
      'preserve-skipped',
    );
    const statusOut = await runGit(
      ctx,
      [
        'diff',
        '--cached',
        '--name-status',
        '-z',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        targetSha,
      ],
      { env: tempCurrent.env },
    );

    const tokens = statusOut.split('\0');
    const toRemove = new Set<string>();
    const toRestore = new Set<string>();
    let cursor = 0;
    while (cursor < tokens.length) {
      const status = tokens[cursor] ?? '';
      if (!status) {
        cursor++;
        continue;
      }
      if (status.startsWith('R') || status.startsWith('C')) {
        const oldPath = tokens[cursor + 1];
        const newPath = tokens[cursor + 2];
        cursor += 3;
        if (oldPath) toRestore.add(oldPath);
        if (newPath) toRemove.add(newPath);
        continue;
      }
      const relPath = tokens[cursor + 1];
      cursor += 2;
      if (!relPath) continue;
      if (status.startsWith('A')) toRemove.add(relPath);
      else if (status.startsWith('M') || status.startsWith('D') || status.startsWith('T')) {
        toRestore.add(relPath);
      }
    }

    const removedUntracked: string[] = [];
    for (const relPath of Array.from(toRemove).sort()) {
      const absPath = resolveWorkspaceRelativePath(ctx.workspaceNative, relPath);
      if (!absPath) continue;
      try {
        const stats = await fs.promises.lstat(absPath);
        if (!stats.isFile()) continue;
        await fs.promises.unlink(absPath);
        removedUntracked.push(relPath);
      } catch (error) {
        if (!isNotFoundError(error)) throw error;
      }
    }

    await runGit(ctx, ['read-tree', targetSha], { env: tempTarget.env });

    const restorePaths: string[] = [];
    for (const relPath of Array.from(toRestore).sort()) {
      const absPath = resolveWorkspaceRelativePath(ctx.workspaceNative, relPath);
      if (!absPath) continue;
      const safety = await inspectRestorePath(ctx.workspaceNative, absPath);
      if (safety === 'blocked') continue;
      if (safety === 'replace-symlink') {
        try {
          await fs.promises.unlink(absPath);
        } catch (error) {
          if (!isNotFoundError(error)) continue;
        }
      }
      restorePaths.push(relPath);
    }

    if (restorePaths.length > 0) {
      await runGit(ctx, ['checkout-index', '-f', '-z', '--stdin'], {
        env: tempTarget.env,
        input: `${restorePaths.join('\0')}\0`,
      });
    }

    await runGit(ctx, ['update-ref', '--no-deref', 'HEAD', targetSha]);
    await runGit(ctx, ['read-tree', targetSha]);

    return {
      restoredSha: targetSha,
      removedUntracked: removedUntracked.sort(),
    };
  } finally {
    await tempCurrent.cleanup();
    await tempTarget.cleanup();
  }
}