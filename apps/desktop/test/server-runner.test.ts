import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  BackendEarlyExitError,
  buildServerEnv,
  buildServerUrl,
  DEFAULT_SERVER_LOG_MAX_BYTES,
  isPortFree,
  openServerLogFd,
  parsePreferredPort,
  pickAvailablePort,
  resolveBackendPaths,
  resolveServerCwd,
  rotateServerLogIfNeeded,
  SERVER_LOG_ROTATED_SUFFIX,
  startServer,
  stopServerTree,
  waitForBootstrap,
} from '../src/server-runner.js';

/** Acquire a genuinely free loopback port and release it immediately. */
function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen({ port: 0, host: '127.0.0.1', exclusive: true }, () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** Bind a loopback port for the duration of a test body. */
function occupyPort(port: number): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => resolve(server));
  });
}

test('parsePreferredPort: default 4310 when unset/empty', () => {
  assert.equal(parsePreferredPort(undefined), 4310);
  assert.equal(parsePreferredPort(''), 4310);
  assert.equal(parsePreferredPort('   '), 4310);
});

test('parsePreferredPort: honors valid override', () => {
  assert.equal(parsePreferredPort('5200'), 5200);
});

test('parsePreferredPort: rejects invalid values with fallback', () => {
  assert.equal(parsePreferredPort('0'), 4310);
  assert.equal(parsePreferredPort('70000'), 4310);
  assert.equal(parsePreferredPort('abc'), 4310);
  assert.equal(parsePreferredPort('4310.5'), 4310);
});

test('parsePreferredPort: custom fallback', () => {
  assert.equal(parsePreferredPort(undefined, 9999), 9999);
  assert.equal(parsePreferredPort('bad', 9999), 9999);
});

test('isPortFree: free port reported free, occupied port reported busy', async () => {
  const port = await getFreePort();
  assert.equal(await isPortFree(port), true);
  const holder = await occupyPort(port);
  try {
    assert.equal(await isPortFree(port), false);
  } finally {
    await new Promise<void>((resolve) => holder.close(() => resolve()));
  }
});

test('pickAvailablePort: returns preferred when free', async () => {
  const port = await getFreePort();
  assert.equal(await pickAvailablePort(port), port);
});

test('pickAvailablePort: falls back to another free port when occupied', async () => {
  const port = await getFreePort();
  const holder = await occupyPort(port);
  try {
    const fallback = await pickAvailablePort(port);
    assert.notEqual(fallback, port);
    assert.ok(fallback >= 1 && fallback <= 65535);
    assert.equal(await isPortFree(fallback), true);
  } finally {
    await new Promise<void>((resolve) => holder.close(() => resolve()));
  }
});

/**
 * Listen on the IPv6 wildcard `::` with an ephemeral port (mirrors the
 * backend's default dual-stack bind). Returns null when IPv6 is unavailable
 * so callers can skip instead of failing on IPv4-only CI hosts.
 */
function occupyDualStackEphemeral(): Promise<{ server: net.Server; port: number } | null> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EAFNOSUPPORT' || error.code === 'EADDRNOTAVAIL') {
        resolve(null);
        return;
      }
      reject(error);
    });
    server.listen({ port: 0, host: '::', exclusive: true }, () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      if (!port) {
        server.close();
        reject(new Error('failed to bind IPv6 ephemeral port'));
        return;
      }
      resolve({ server, port });
    });
  });
}

test('isPortFree / pickAvailablePort: port occupied on IPv6 dual-stack :: is busy', async () => {
  const holder = await occupyDualStackEphemeral();
  if (!holder) return; // IPv6 unavailable on this host
  try {
    assert.equal(await isPortFree(holder.port), false);
    const fallback = await pickAvailablePort(holder.port);
    assert.notEqual(fallback, holder.port);
    assert.ok(fallback >= 1 && fallback <= 65535);
    assert.equal(await isPortFree(fallback), true);
  } finally {
    await new Promise<void>((resolve) => holder.server.close(() => resolve()));
  }
});

test('isPortFree: port occupied on IPv4 127.0.0.1 is busy', async () => {
  const port = await getFreePort();
  const holder = await occupyPort(port);
  try {
    assert.equal(await isPortFree(port), false);
  } finally {
    await new Promise<void>((resolve) => holder.close(() => resolve()));
  }
});

test('resolveBackendPaths: dev mode maps to repo layout with system node', () => {
  // Cross-platform absolute path: path.resolve(x) === x on win32/linux/darwin.
  const repoRoot = path.resolve('/repo/super-agent');
  const paths = resolveBackendPaths({ packaged: false, repoRoot });
  assert.equal(paths.entry, path.join(repoRoot, 'apps', 'server', 'dist', 'index.js'));
  assert.equal(paths.workspaceRoot, path.resolve(repoRoot));
  assert.equal(paths.webDistDir, path.join(repoRoot, 'apps', 'web', 'dist'));
  assert.equal(paths.harnessesRoot, path.join(repoRoot, 'harnesses'));
  assert.equal(
    paths.linuxNodeAppDir,
    path.join(repoRoot, 'deploy', 'super-agent-linux-node', 'app'),
  );
});

test('resolveBackendPaths: packaged mode on win32 uses runtime/node.exe', () => {
  // Cross-platform absolute path: path.resolve(x) === x on win32/linux/darwin.
  const resourcesPath = path.resolve('/app/resources');
  const paths = resolveBackendPaths({ packaged: true, resourcesPath, platform: 'win32' });
  const backendRoot = path.join(resourcesPath, 'backend');
  assert.equal(paths.entry, path.join(backendRoot, 'apps', 'server', 'dist', 'index.js'));
  assert.equal(paths.nodeExecutable, path.join(resourcesPath, 'runtime', 'node.exe'));
  assert.equal(paths.workspaceRoot, backendRoot);
  assert.equal(paths.webDistDir, path.join(backendRoot, 'apps', 'web', 'dist'));
  assert.equal(paths.harnessesRoot, path.join(backendRoot, 'harnesses'));
  assert.equal(paths.linuxNodeAppDir, path.join(backendRoot, 'linux-node-app'));
});

test('resolveBackendPaths: packaged mode on darwin uses runtime/node', () => {
  // Cross-platform absolute path: path.resolve(x) === x on win32/linux/darwin.
  const resourcesPath = path.resolve('/app/resources');
  const paths = resolveBackendPaths({ packaged: true, resourcesPath, platform: 'darwin' });
  const backendRoot = path.join(resourcesPath, 'backend');
  assert.equal(paths.entry, path.join(backendRoot, 'apps', 'server', 'dist', 'index.js'));
  assert.equal(paths.nodeExecutable, path.join(resourcesPath, 'runtime', 'node'));
  assert.equal(paths.workspaceRoot, backendRoot);
  assert.equal(paths.linuxNodeAppDir, path.join(backendRoot, 'linux-node-app'));
});

test('resolveBackendPaths: packaged without resourcesPath falls back to dev layout', () => {
  const paths = resolveBackendPaths({ packaged: true });
  assert.equal(
    paths.entry,
    path.join(path.resolve(process.cwd()), 'apps', 'server', 'dist', 'index.js'),
  );
  assert.equal(paths.nodeExecutable, process.execPath);
});

test('buildServerEnv: passes explicit PORT to the backend process', () => {
  const env = buildServerEnv(51234);
  assert.equal(env.PORT, '51234');
  assert.equal(env.PYTHONUTF8, '1');
});

test('buildServerEnv: forwards master key only when provided', () => {
  const key = 'b'.repeat(64);
  const withKey = buildServerEnv(51234, key);
  assert.equal(withKey.SUPER_AGENT_MASTER_KEY, key);
  const withoutKey = buildServerEnv(51234);
  assert.equal(withoutKey.SUPER_AGENT_MASTER_KEY, undefined);
});

test('buildServerEnv: forwards SUPER_AGENT_LINUX_NODE_APP_DIR when unset and dir exists', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-linux-node-app-'));
  const prev = process.env.SUPER_AGENT_LINUX_NODE_APP_DIR;
  try {
    delete process.env.SUPER_AGENT_LINUX_NODE_APP_DIR;
    const withExisting = buildServerEnv(51234, undefined, tmpDir);
    assert.equal(withExisting.SUPER_AGENT_LINUX_NODE_APP_DIR, tmpDir);

    const missingDir = path.join(tmpDir, 'does-not-exist');
    const withMissing = buildServerEnv(51234, undefined, missingDir);
    assert.equal(withMissing.SUPER_AGENT_LINUX_NODE_APP_DIR, undefined);

    process.env.SUPER_AGENT_LINUX_NODE_APP_DIR = '/explicit/override';
    const withOverride = buildServerEnv(51234, undefined, tmpDir);
    assert.equal(withOverride.SUPER_AGENT_LINUX_NODE_APP_DIR, '/explicit/override');
  } finally {
    if (prev === undefined) delete process.env.SUPER_AGENT_LINUX_NODE_APP_DIR;
    else process.env.SUPER_AGENT_LINUX_NODE_APP_DIR = prev;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildServerUrl: loopback http url', () => {
  assert.equal(buildServerUrl(4310), 'http://127.0.0.1:4310');
});

test('waitForBootstrap: resolves once probe returns HTTP 200', async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return calls < 2 ? new Response('pending', { status: 503 }) : new Response('{}', { status: 200 });
  }) as typeof fetch;
  await waitForBootstrap('http://127.0.0.1:4310', {
    intervalMs: 1,
    timeoutMs: 1_000,
    fetchImpl,
  });
  assert.ok(calls >= 2);
});

test('waitForBootstrap: rejects after timeout when probe never succeeds', async () => {
  const fetchImpl = (async () => {
    throw new Error('ECONNREFUSED');
  }) as typeof fetch;
  await assert.rejects(
    waitForBootstrap('http://127.0.0.1:4310', {
      intervalMs: 1,
      timeoutMs: 30,
      fetchImpl,
    }),
    /bootstrap timeout/,
  );
});

test('waitForBootstrap: aborts immediately when child exits early and includes stderr/log summary', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-bootstrap-early-exit-'));
  try {
    const entry = path.join(dir, 'crash-server.mjs');
    fs.writeFileSync(
      entry,
      "process.stderr.write('Error: failed to decrypt secret\\n'); setTimeout(() => process.exit(1), 40);",
      'utf8',
    );
    const logPath = path.join(dir, 'logs', 'server.log');
    const child = startServer({
      paths: {
        entry,
        nodeExecutable: process.execPath,
        workspaceRoot: dir,
        webDistDir: dir,
        harnessesRoot: dir,
        linuxNodeAppDir: path.join(dir, 'missing-linux-app'),
      },
      port: 4310,
      env: { ...process.env },
      logFilePath: logPath,
    });

    const fetchImpl = (async () => {
      throw new Error('ECONNREFUSED');
    }) as typeof fetch;

    const startedAt = Date.now();
    await assert.rejects(
      waitForBootstrap('http://127.0.0.1:4310', {
        intervalMs: 500,
        timeoutMs: 25_000,
        fetchImpl,
        child,
        logFilePath: logPath,
      }),
      (error: unknown) => {
        assert.ok(error instanceof BackendEarlyExitError);
        assert.equal(error.code, 1);
        assert.match(error.message, /code=1/);
        assert.match(error.message, /failed to decrypt secret/);
        assert.ok(error.message.includes(logPath));
        return true;
      },
    );
    assert.ok(Date.now() - startedAt < 1_000, 'should fail immediately instead of waiting 25s');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('waitForBootstrap: rejects immediately when getEarlyExitError reports prior exit', async () => {
  const fetchImpl = (async () => {
    throw new Error('should not even probe');
  }) as typeof fetch;
  const startedAt = Date.now();
  await assert.rejects(
    waitForBootstrap('http://127.0.0.1:4310', {
      intervalMs: 500,
      timeoutMs: 25_000,
      fetchImpl,
      getEarlyExitError: () => 'code=1',
    }),
    (error: unknown) => {
      assert.ok(error instanceof BackendEarlyExitError);
      assert.match(error.message, /code=1/);
      return true;
    },
  );
  assert.ok(Date.now() - startedAt < 200);
});

/**
 * Whether any live (non-zombie) process remains in `pgid`.
 *
 * `kill(-pgid, 0)` alone is not reliable on Linux: a killed process remains in
 * the process table (and its process group) as a Zombie (`Z`) until its parent
 * reaps it. Reparented grandchildren are reaped by PID 1, which in containers
 * may never reap them, so a fully torn-down tree would otherwise look alive
 * forever. On Linux we inspect /proc/<pid>/stat to ignore Z/X entries; other
 * platforms fall back to the process-group signal probe.
 */
function hasLiveProcessInGroup(pgid: number): boolean {
  if (process.platform === 'linux') {
    try {
      let sawLive = false;
      for (const entry of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        let stat: string;
        try {
          stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
        } catch {
          continue; // process vanished between readdir and read
        }
        // comm may contain spaces/parens; fields resume after the last ')'.
        const closeParen = stat.lastIndexOf(')');
        if (closeParen < 0) continue;
        const fields = stat.slice(closeParen + 2).split(' ');
        const state = fields[0];
        const pgrp = Number(fields[2]);
        if (pgrp !== pgid) continue;
        if (state === 'Z' || state === 'X' || state === 'x') continue;
        sawLive = true;
      }
      return sawLive;
    } catch {
      // Fall through to the generic probe if /proc is unavailable.
    }
  }
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

test('stopServerTree: synchronously tears down a detached process tree', async () => {
  // Windows path uses taskkill /T /F; exercised by the packaged build there.
  if (process.platform === 'win32') return;
  const child = spawn('sh', ['-c', 'sleep 30 & wait'], {
    detached: true, // own process group, mirroring startServer on POSIX
    stdio: 'ignore',
  });
  assert.ok(child.pid);
  const pgid = child.pid;
  stopServerTree(child);
  // The whole group (sh + its `sleep` grandchild) must be gone right away,
  // without waiting for any timer or pending event-loop callback.
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (!hasLiveProcessInGroup(pgid)) {
      return; // no live process left in group — synchronous cleanup confirmed
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail('process tree still alive after stopServerTree returned');
});

test('stopServerTree: no-op for a child that already exited', async () => {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
    stdio: 'ignore',
  });
  await new Promise((resolve) => child.once('exit', resolve));
  stopServerTree(child); // must not throw
});

test('rotateServerLogIfNeeded rotates oversized log to .1 and overwrites previous archive', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-server-log-'));
  try {
    const logPath = path.join(dir, 'server.log');
    assert.equal(rotateServerLogIfNeeded(logPath, 100), false); // missing

    fs.writeFileSync(logPath, 'small', 'utf8');
    assert.equal(rotateServerLogIfNeeded(logPath, 100), false);
    assert.equal(fs.readFileSync(logPath, 'utf8'), 'small');

    fs.writeFileSync(logPath, 'x'.repeat(101), 'utf8');
    const rotatedPath = `${logPath}${SERVER_LOG_ROTATED_SUFFIX}`;
    fs.writeFileSync(rotatedPath, 'old archive', 'utf8');
    assert.equal(rotateServerLogIfNeeded(logPath, 100), true);
    assert.equal(fs.existsSync(logPath), false);
    assert.equal(fs.readFileSync(rotatedPath, 'utf8'), 'x'.repeat(101));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('openServerLogFd creates parent dirs and appends', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-server-log-open-'));
  try {
    const logPath = path.join(dir, 'nested', 'logs', 'server.log');
    const fd = openServerLogFd(logPath, DEFAULT_SERVER_LOG_MAX_BYTES);
    fs.writeSync(fd, 'hello\n');
    fs.closeSync(fd);
    assert.equal(fs.readFileSync(logPath, 'utf8'), 'hello\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('startServer redirects stdout/stderr to logFilePath and closes descriptor on exit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-server-log-run-'));
  try {
    const entry = path.join(dir, 'fake-server.mjs');
    fs.writeFileSync(
      entry,
      "process.stdout.write('stdout-line\\n'); process.stderr.write('stderr-line\\n'); setTimeout(() => process.exit(0), 20);",
      'utf8',
    );
    const logPath = path.join(dir, 'logs', 'server.log');
    const child = startServer({
      paths: {
        entry,
        nodeExecutable: process.execPath,
        workspaceRoot: dir,
        webDistDir: dir,
        harnessesRoot: dir,
        linuxNodeAppDir: path.join(dir, 'missing-linux-app'),
      },
      port: 4310,
      env: { ...process.env },
      logFilePath: logPath,
    });
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    const contents = fs.readFileSync(logPath, 'utf8');
    assert.match(contents, /stdout-line/);
    assert.match(contents, /stderr-line/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function isPathInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function normalizePathForCompare(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

test('resolveServerCwd: packaged mode excludes resources/backend and the install tree', () => {
  const resourcesPath = path.resolve('/app/resources');
  const paths = resolveBackendPaths({ packaged: true, resourcesPath, platform: 'win32' });
  const backendRoot = path.join(resourcesPath, 'backend');
  const appRoot = path.dirname(resourcesPath);

  // Default packaged cwd falls outside the versioned install tree.
  const fallback = resolveServerCwd(paths);
  assert.equal(fallback, os.tmpdir());
  assert.equal(isPathInside(backendRoot, fallback), false);
  assert.equal(isPathInside(appRoot, fallback), false);

  // A stable dir outside the install tree (e.g. Electron userData) is honored.
  const stableDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-stable-cwd-'));
  try {
    assert.equal(resolveServerCwd(paths, stableDir), path.resolve(stableDir));
  } finally {
    fs.rmSync(stableDir, { recursive: true, force: true });
  }

  // Any explicit cwd inside the install tree is rejected.
  assert.equal(resolveServerCwd(paths, path.join(backendRoot, 'data')), os.tmpdir());
  assert.equal(resolveServerCwd(paths, resourcesPath), os.tmpdir());
  assert.equal(resolveServerCwd(paths, path.join(appRoot, 'logs')), os.tmpdir());

  // Heuristic detection even when `packaged` is not flagged explicitly.
  const unpackagedFlag = resolveBackendPaths({ packaged: false, repoRoot: path.resolve('/repo/x') });
  const detected = { ...unpackagedFlag, packaged: undefined, workspaceRoot: backendRoot };
  assert.equal(resolveServerCwd(detected), os.tmpdir());
});

test('resolveServerCwd: dev mode keeps workspaceRoot unless overridden', () => {
  const repoRoot = path.resolve('/repo/super-agent');
  const paths = resolveBackendPaths({ packaged: false, repoRoot });
  assert.equal(resolveServerCwd(paths), paths.workspaceRoot);
  assert.equal(resolveServerCwd(paths, path.resolve('/custom-cwd')), path.resolve('/custom-cwd'));
});

test('startServer: packaged cwd never lands in resources/backend and creates missing serverCwd', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-start-cwd-'));
  try {
    const entry = path.join(root, 'emit-cwd.mjs');
    fs.writeFileSync(entry, 'process.stdout.write(process.cwd());', 'utf8');
    const installDir = path.join(root, 'install');
    const resourcesPath = path.join(installDir, 'resources');
    const backendRoot = path.join(resourcesPath, 'backend');
    const packagedPaths = {
      ...resolveBackendPaths({ packaged: true, resourcesPath, platform: process.platform }),
      entry,
      nodeExecutable: process.execPath,
    };

    const runAndReadCwd = (paths: typeof packagedPaths, serverCwd?: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const child = startServer({
          paths,
          port: 4310,
          env: { ...process.env },
          stdio: 'pipe',
          serverCwd,
        });
        let out = '';
        child.stdout?.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
        });
        child.once('error', reject);
        child.once('exit', (code) => {
          if (code !== 0) reject(new Error(`fake server exited with code ${code}`));
          else resolve(out.trim());
        });
      });

    // No explicit cwd → OS temp dir, never inside resources/backend or install dir.
    const defaultCwd = await runAndReadCwd(packagedPaths);
    assert.equal(normalizePathForCompare(defaultCwd), normalizePathForCompare(os.tmpdir()));
    assert.equal(isPathInside(backendRoot, defaultCwd), false);
    assert.equal(isPathInside(installDir, defaultCwd), false);

    // Missing explicit cwd outside the install tree is created and used.
    const userDataDir = path.join(root, 'user-data', 'nested');
    const explicitCwd = await runAndReadCwd(packagedPaths, userDataDir);
    assert.equal(normalizePathForCompare(explicitCwd), normalizePathForCompare(userDataDir));
    assert.equal(fs.existsSync(userDataDir), true);

    // Explicit cwd inside resources/backend is rejected in favor of the fallback.
    const rejectedCwd = await runAndReadCwd(packagedPaths, path.join(backendRoot, 'data'));
    assert.equal(normalizePathForCompare(rejectedCwd), normalizePathForCompare(os.tmpdir()));
    assert.equal(isPathInside(backendRoot, rejectedCwd), false);

    // Dev mode keeps repoRoot as cwd.
    const repoRoot = path.join(root, 'repo');
    fs.mkdirSync(repoRoot, { recursive: true });
    const devPaths = {
      ...resolveBackendPaths({ packaged: false, repoRoot }),
      entry,
      nodeExecutable: process.execPath,
    };
    const devCwd = await runAndReadCwd(devPaths);
    assert.equal(normalizePathForCompare(devCwd), normalizePathForCompare(repoRoot));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
