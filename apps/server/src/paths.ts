import os from 'node:os';
import path from 'node:path';

export interface AppPaths {
  appDataDir: string;
  dataDir: string;
  dbPath: string;
  uploadsDir: string;
  /** Per-project / per-goal ledger, plan history, handovers and evidence files. */
  goalsDir: string;
  worktreesRoot: string;
  cacheDir: string;
  logsDir: string;
  /** Fixed working directory for the built-in "global chat" (scattered, project-less work). */
  globalWorkspaceDir: string;
  /**
   * Platform-exclusive skills root. Folder-as-source-of-truth: every direct
   * child directory containing a `SKILL.md` is a live skill. Kept fully
   * separate from host dirs such as `~/.claude`, `~/.agents` or `~/.codex`.
   */
  skillsDir: string;
}

/**
 * Resolve the external control-plane data locations (database, uploads,
 * worktrees, cache, logs) under the OS application data directory.
 *
 * Dev and prod use separate directories so that a dev instance never mutates
 * production data. Explicit env overrides always win.
 */
export function resolveAppPaths(isDev: boolean): AppPaths {
  const appDirName = isDev ? 'SuperAgent-dev' : 'SuperAgent';

  let defaultAppDataDir: string;
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    defaultAppDataDir = path.join(localAppData, appDirName);
  } else if (process.platform === 'darwin') {
    defaultAppDataDir = path.join(os.homedir(), 'Library', 'Application Support', appDirName);
  } else {
    const xdgDataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
    defaultAppDataDir = path.join(xdgDataHome, isDev ? 'super-agent-dev' : 'super-agent');
  }

  const appDataDir = process.env.SUPER_AGENT_DATA_DIR
    ? path.resolve(process.env.SUPER_AGENT_DATA_DIR)
    : defaultAppDataDir;

  const dataDir = path.join(appDataDir, 'data');
  const dbPath = process.env.SUPER_AGENT_DB || path.join(dataDir, 'super-agent.db');
  const uploadsDir = process.env.SUPER_AGENT_DB
    ? path.join(path.dirname(dbPath), 'uploads')
    : path.join(dataDir, 'uploads');
  const worktreesRoot = process.env.SUPER_AGENT_WORKTREES
    ? path.resolve(process.env.SUPER_AGENT_WORKTREES)
    : path.join(appDataDir, 'worktrees');

  return {
    appDataDir,
    dataDir,
    dbPath,
    uploadsDir,
    goalsDir: path.join(dataDir, 'goals'),
    worktreesRoot,
    cacheDir: path.join(appDataDir, 'cache'),
    logsDir: path.join(appDataDir, 'logs'),
    globalWorkspaceDir: path.join(appDataDir, 'global-workspace'),
    skillsDir: path.join(appDataDir, 'skills'),
  };
}
