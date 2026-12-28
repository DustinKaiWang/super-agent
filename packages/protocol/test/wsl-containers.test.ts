import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CreateWslContainerRequestSchema,
  RecreateWslContainerRequestSchema,
  WSL_CONTAINER_CLI_ORDER,
  WslContainerCliIdSchema,
  WslContainerLoginCommandSchema,
  WslContainerRuntimeStateSchema,
  WslDistroInfoSchema,
  WslEnvStatusSchema,
  WslManagedContainerSchema,
} from '../src/index.ts';

test('WslContainerCliIdSchema and WSL_CONTAINER_CLI_ORDER match expected order', () => {
  assert.deepEqual([...WslContainerCliIdSchema.options], ['claude-code', 'codex', 'grok-build']);
  assert.deepEqual([...WSL_CONTAINER_CLI_ORDER], ['claude-code', 'codex', 'grok-build']);
  assert.equal(WslContainerCliIdSchema.safeParse('codex').success, true);
  assert.equal(WslContainerCliIdSchema.safeParse('pi').success, false);
});

test('WslContainerRuntimeStateSchema enumerates runtime states', () => {
  assert.deepEqual([...WslContainerRuntimeStateSchema.options], [
    'running',
    'stopped',
    'missing',
    'unknown',
  ]);
  assert.equal(WslContainerRuntimeStateSchema.safeParse('running').success, true);
  assert.equal(WslContainerRuntimeStateSchema.safeParse('paused').success, false);
});

test('WslDistroInfoSchema and WslEnvStatusSchema validate status payloads', () => {
  const distro = WslDistroInfoSchema.parse({
    name: 'Ubuntu-24.04',
    state: 'Running',
    version: 2,
    isDefault: true,
    dockerAvailable: true,
    dockerVersion: '27.5.1',
  });
  assert.equal(distro.dockerError, undefined);

  const env = WslEnvStatusSchema.parse({
    supported: true,
    platform: 'win32',
    wslAvailable: true,
    distros: [distro],
    defaultDistro: 'Ubuntu-24.04',
    linuxNodeAppReady: true,
    linuxNodeAppDir: 'deploy/super-agent-linux-node/app',
    canAutoBuildLinuxNodeApp: true,
    error: null,
  });
  assert.equal(env.distros.length, 1);
  assert.equal(env.error, null);
  assert.equal(WslDistroInfoSchema.safeParse({ ...distro, version: 2.5 }).success, false);
});

test('WslContainerLoginCommandSchema and WslManagedContainerSchema validate container records', () => {
  const loginCommand = WslContainerLoginCommandSchema.parse({
    cli: 'claude-code',
    command: 'wsl -d Ubuntu -- docker exec -it sa-wsl-1 claude login',
  });

  const container = WslManagedContainerSchema.parse({
    nodeId: 'wsl-node-1',
    name: 'Dev Container',
    wslDistro: 'Ubuntu-24.04',
    containerName: 'sa-wsl-1',
    containerId: 'abc123',
    liveContainerId: 'abc123',
    imageTag: 'super-agent-linux-node:latest',
    clis: ['claude-code', 'codex'],
    port: 4321,
    endpoint: 'http://127.0.0.1:4321',
    runtimeState: 'running',
    sameInstance: true,
    recreateCount: 0,
    loginCommands: [loginCommand],
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z',
    lastRecreatedAt: null,
  });
  assert.equal(container.port, 4321);
  assert.equal(
    WslManagedContainerSchema.safeParse({ ...container, port: 80 }).success,
    false,
  );
  assert.equal(
    WslManagedContainerSchema.safeParse({ ...container, port: 70000 }).success,
    false,
  );
  assert.equal(
    WslManagedContainerSchema.safeParse({ ...container, recreateCount: -1 }).success,
    false,
  );
});

test('CreateWslContainerRequestSchema trims, defaults clis, deduplicates and validates bounds', () => {
  const minimal = CreateWslContainerRequestSchema.parse({ name: '  Minimal Pi  ' });
  assert.equal(minimal.name, 'Minimal Pi');
  assert.deepEqual(minimal.clis, []);
  assert.equal(minimal.wslDistro, undefined);
  assert.equal(minimal.port, undefined);

  const deduped = CreateWslContainerRequestSchema.parse({
    name: 'Full',
    wslDistro: '  Ubuntu  ',
    clis: ['codex', 'claude-code', 'codex'],
    port: 1024,
    rebuildImage: true,
  });
  assert.equal(deduped.wslDistro, 'Ubuntu');
  assert.deepEqual(deduped.clis, ['codex', 'claude-code']);
  assert.equal(deduped.port, 1024);
  assert.equal(deduped.rebuildImage, true);

  assert.equal(CreateWslContainerRequestSchema.safeParse({ name: '   ' }).success, false);
  assert.equal(
    CreateWslContainerRequestSchema.safeParse({ name: 'a'.repeat(81) }).success,
    false,
  );
  assert.equal(
    CreateWslContainerRequestSchema.safeParse({ name: 'ok', port: 1023 }).success,
    false,
  );
  assert.equal(
    CreateWslContainerRequestSchema.safeParse({ name: 'ok', port: 65536 }).success,
    false,
  );
  assert.equal(
    CreateWslContainerRequestSchema.safeParse({ name: 'ok', clis: ['invalid'] }).success,
    false,
  );
});

test('RecreateWslContainerRequestSchema allows empty object and validates optional clis', () => {
  const empty = RecreateWslContainerRequestSchema.parse({});
  assert.equal(empty.clis, undefined);
  assert.equal(empty.rebuildImage, undefined);

  const full = RecreateWslContainerRequestSchema.parse({
    clis: ['grok-build', 'grok-build'],
    rebuildImage: false,
  });
  assert.deepEqual(full.clis, ['grok-build']);
  assert.equal(full.rebuildImage, false);

  assert.equal(
    RecreateWslContainerRequestSchema.safeParse({ clis: ['unknown'] }).success,
    false,
  );
});
