import crypto from 'node:crypto';

/**
 * 跨模块共享的工作区限制常量与路径安全工具。
 *
 * 这些常量刻意放在 node-runtime 内（而不是散落在 server / node-daemon / shadow-git），
 * 让本地快照、远端快照与拓扑探测使用同一套上限与目录跳过规则。
 */

/** 本地 shadow git 快照单文件上限（10MB）：超过即跳过，避免把大二进制塞进快照库。 */
export const SHADOW_GIT_MAX_FILE_BYTES = 10 * 1024 * 1024;

/** 远端快照（remote-node-client 打包上行）单文件上限（5MB）：比本地更保守，控住传输体积。 */
export const REMOTE_SNAPSHOT_MAX_FILE_BYTES = 5 * 1024 * 1024;

/**
 * 工作区扫描时跳过的目录名：依赖、VCS 元数据、构建产物、虚拟环境与 Super Agent 自身目录，
 * 遍历子仓 / 快照时都不应进入。
 */
export const WORKSPACE_SCAN_SKIP_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  '.venv',
  'venv',
  'dist',
  'build',
  '.next',
  '.nuxt',
  'target',
  '.super-agent',
  '__pycache__',
  '.cache',
]);

const STORAGE_KEY_BASE_MAX_LENGTH = 48;
const STORAGE_KEY_HASH_LENGTH = 8;

/**
 * 归一化仓库标识：统一为 posix 相对路径（无首尾斜杠、无 `./` 段），
 * 根仓用 `'.'` 表示；绝对路径与 `..` 穿越一律抛错，绝不做静默消解。
 */
export function normalizeRepoId(relPath: string): string {
  if (typeof relPath !== 'string') {
    throw new Error('无效的仓库路径：必须是字符串。');
  }
  const raw = relPath.trim();
  if (!raw) return '.';
  if (raw.includes('\0')) {
    throw new Error('无效的仓库路径：不允许包含空字符。');
  }
  const unified = raw.replace(/\\/g, '/');
  if (unified.startsWith('/') || /^[A-Za-z]:/.test(unified)) {
    throw new Error(`仓库标识必须是工作区内的相对路径，收到绝对路径: ${relPath}`);
  }

  const segments: string[] = [];
  for (const segment of unified.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      throw new Error(`仓库标识不允许包含 ".." 穿越段: ${relPath}`);
    }
    segments.push(segment);
  }
  return segments.length > 0 ? segments.join('/') : '.';
}

/**
 * 把 repoId 映射为安全的单层目录键，用于 `<worktreesRoot>/<projId>/<repoKey>`
 * 与远端 `<projId>/<repoKey>` 这类必须扁平化的目录布局：
 * - 根仓 `'.'` → `'root'`；
 * - 子路径保留可读前缀，但追加 repoId 的短 hash，
 *   避免 `a/b` 与 `a-b` 这种「扁平化后同名」的碰撞互相覆盖。
 */
export function repoIdToStorageKey(repoId: string): string {
  const normalized = normalizeRepoId(repoId);
  if (normalized === '.') return 'root';

  const hash = crypto.createHash('sha1').update(normalized).digest('hex').slice(0, STORAGE_KEY_HASH_LENGTH);
  const base = normalized
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+/, '')
    .replace(/[-.]+$/, '')
    .slice(0, STORAGE_KEY_BASE_MAX_LENGTH)
    .replace(/[-.]+$/, '');

  return `${base || 'repo'}-${hash}`;
}
