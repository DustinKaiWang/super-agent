/**
 * 服务端 `SecretVault` 启动引导。
 *
 * - 正常运行时用 `dataDir`（与 SQLite 同目录）下的 `.master.key`，或
 *   `SUPER_AGENT_MASTER_KEY` 提供的密钥；
 * - `:memory:` / 未提供 `dataDir`（纯内存单测）时退化为临时目录里的进程内随机密钥，
 *   绝不把密钥写进业务数据目录。
 *
 * 调用方必须在读取 `SUPER_AGENT_MASTER_KEY` 后立刻把它从 `process.env` 删除，
 * 以免任何 Operator / Harness 子进程继承主密钥。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSecretVault, type SecretVault } from './secret-vault.js';

export interface ServerSecretVaultOptions {
  /** SQLite 路径；`:memory:` / 空视为内存模式。 */
  dbPath?: string | null;
  /** 持久化数据目录（密钥文件落点）。 */
  dataDir?: string | null;
  /** 调用方已从环境读出的主密钥（读出后应立即从 `process.env` 删除）。 */
  envMasterKey?: string;
}

export function createServerSecretVault(options: ServerSecretVaultOptions): SecretVault {
  const dbPath = (options.dbPath ?? '').trim();
  const dataDir = (options.dataDir ?? '').trim();
  const inMemory = dbPath === '' || dbPath === ':memory:' || dataDir === '';

  if (!inMemory) {
    return createSecretVault({ dataDir, envMasterKey: options.envMasterKey });
  }

  const scratchDir = mkdtempSync(join(tmpdir(), 'sa-vault-'));
  const cleanup = (): void => {
    try {
      rmSync(scratchDir, { recursive: true, force: true });
    } catch {
      // Best-effort: a leftover temp dir must never break shutdown.
    }
  };
  process.once('exit', cleanup);
  return createSecretVault({ dataDir: scratchDir, envMasterKey: options.envMasterKey });
}
