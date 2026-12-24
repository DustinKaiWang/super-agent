import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HarnessEngine, NodeMetrics, NodeSpecs } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import {
  HarnessSynthesizerError,
  resolveOrEnsureHarness,
  syncManagedSdkHarnesses,
  type HarnessSynthesizerDeps,
} from '../src/harness-synthesizer.ts';

const SPECS: NodeSpecs = {
  os: 'linux',
  arch: 'x64',
  runtime: 'host',
  cpuCores: 8,
  cpuLabel: 'Test CPU',
  ramTotalGb: 16,
  diskTotalGb: 128,
  cgroupLimited: false,
};

const METRICS: NodeMetrics = {
  cpuPct: 5,
  ramUsedGb: 2,
  ramFreeGb: 14,
  diskFreeGb: 100,
  gpu: null,
  activeOperators: 0,
  sampledAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
};

/** Engine catalog mirroring `Orchestrator.listEngines()` (4 known engines). */
const ENGINES: HarnessEngine[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    description: 'Anthropic SDK OR local claude CLI',
    defaultMode: 'sdk',
    defaultBaseUrl: 'https://api.anthropic.com',
    supports1m: true,
    cliBinaryHint: 'claude',
    supportsCompact: true,
    compactUnsupportedReason: null,
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    description: 'CLI-only engine',
    defaultMode: 'cli',
    supportedModes: ['cli'],
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    supports1m: false,
    cliBinaryHint: 'agy',
    supportsCompact: false,
    compactUnsupportedReason: null,
  },
  {
    id: 'codex',
    name: 'Codex',
    description: 'OpenAI Codex SDK or CLI',
    defaultMode: 'cli',
    defaultBaseUrl: 'https://api.openai.com/v1',
    supports1m: false,
    cliBinaryHint: 'codex',
    supportsCompact: false,
    compactUnsupportedReason: null,
  },
  {
    id: 'pi',
    name: 'Pi',
    description: 'Pi SDK-only engine',
    defaultMode: 'sdk',
    supportedModes: ['sdk'],
    defaultBaseUrl: '',
    supports1m: false,
    cliBinaryHint: '',
    supportsCompact: true,
    compactUnsupportedReason: null,
  },
];

function addNode(db: SuperAgentDb, id: string, kind: 'local' | 'remote' = 'local'): void {
  db.upsertNode({ id, name: id, kind, status: 'online', specs: SPECS, metrics: METRICS });
}

function makeDeps(db: SuperAgentDb): HarnessSynthesizerDeps {
  const store = db.getCredentialStore();
  return {
    db,
    engines: ENGINES,
    listCredentials: () => store.listCredentials(),
  };
}

function addCredential(
  db: SuperAgentDb,
  protocol: 'anthropic' | 'openai-chat' | 'openai-responses',
  baseUrl: string,
  opts: { name?: string; enabled?: boolean } = {},
): string {
  const store = db.getCredentialStore();
  const created = store.createCredential({
    name: opts.name ?? `${protocol}-${baseUrl}`,
    apiKey: 'sk-test',
    endpoints: [{ protocol, baseUrl, enabled: true }],
    enabled: opts.enabled !== false,
  });
  return created.id;
}

function expectSynthError(fn: () => unknown, status: number, code: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof HarnessSynthesizerError, `expected HarnessSynthesizerError, got ${String(caught)}`);
  assert.equal(caught.status, status);
  assert.equal(caught.code, code);
}

/* ------------------------------------------------------------------ *
 * 1) Managed SDK top-up: gated on credentials, idempotent, node-aware  *
 * ------------------------------------------------------------------ */

test('sync creates nothing without a matching enabled credential', () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');
  const deps = makeDeps(db);

  assert.deepEqual(syncManagedSdkHarnesses(deps), { createdIds: [], skipped: 0 });

  // A disabled credential must not unlock synthesis either.
  addCredential(db, 'anthropic', 'https://api.anthropic.com', { enabled: false });
  assert.deepEqual(syncManagedSdkHarnesses(deps), { createdIds: [], skipped: 0 });
  assert.equal(db.listHarnesses().length, 0);
  db.close();
});

test('sync tops up claude-code and pi SDK once an anthropic credential exists, then goes idempotent', () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');
  const deps = makeDeps(db);
  addCredential(db, 'anthropic', 'https://api.anthropic.com');

  const first = syncManagedSdkHarnesses(deps);
  assert.equal(first.createdIds.length, 2);
  const harnesses = db.listHarnesses();
  assert.deepEqual(
    harnesses.map((h) => h.adapterId).sort(),
    ['claude-code', 'pi'],
  );
  const created = harnesses.find((h) => h.adapterId === 'claude-code')!;
  assert.equal(created.mode, 'sdk');
  assert.equal(created.nodeId, 'node-a');
  assert.equal(created.enabled, true);
  assert.equal(created.preferredCredentialId ?? null, null);
  // harness note is retired: managed rows never carry prefilled copy.
  assert.equal(created.note, '');
  assert.deepEqual([...first.createdIds].sort(), harnesses.map((h) => h.id).sort());

  const second = syncManagedSdkHarnesses(deps);
  assert.deepEqual(second.createdIds, []);
  assert.equal(second.skipped, 2);
  assert.equal(db.listHarnesses().length, 2);
  db.close();
});

test('sync skips disabled nodes and only targets SDK-capable engines', () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');
  addNode(db, 'node-b');
  db.updateNodeConfig('node-b', { enabled: false });
  const deps = makeDeps(db);
  addCredential(db, 'anthropic', 'https://api.anthropic.com');
  addCredential(db, 'openai-chat', 'https://api.deepseek.com');

  const result = syncManagedSdkHarnesses(deps);
  const harnesses = db.listHarnesses();
  // claude-code + pi on node-a only; antigravity is CLI-only and codex
  // needs an openai-responses credential (openai-chat does not count).
  assert.deepEqual(
    harnesses.map((h) => `${h.adapterId}:${h.nodeId}`).sort(),
    ['claude-code:node-a', 'pi:node-a'],
  );
  assert.equal(result.createdIds.length, 2);
  assert.ok(harnesses.every((h) => h.nodeId !== 'node-b'));
  db.close();
});

/* ------------------------------------------------------------------ *
 * 2) Zero-breakage: existing rows are never overwritten or duplicated  *
 * ------------------------------------------------------------------ */

test('sync leaves a manual harness (custom key/relay/name/preference) untouched', () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');
  const deps = makeDeps(db);
  const credId = addCredential(db, 'anthropic', 'https://api.anthropic.com');

  const manual = db.createHarness({
    adapterId: 'claude-code',
    nodeId: 'node-a',
    name: 'My Claude',
    mode: 'sdk',
    cliPath: '',
    baseUrl: 'https://relay.example.com',
    apiKey: 'sk-manual',
    customHeaders: '{"x-tenant":"a"}',
    note: 'hand-written',
    preferredCredentialId: credId,
  });

  const result = syncManagedSdkHarnesses(deps);
  // Only pi (which also supports anthropic) is synthesized; manual claude-code is skipped.
  assert.equal(result.createdIds.length, 1);
  assert.equal(result.skipped, 1);

  const rows = db.listHarnesses();
  assert.equal(rows.length, 2);
  const after = rows.find((h) => h.id === manual.id)!;
  assert.equal(after.name, 'My Claude');
  assert.equal(after.baseUrl, 'https://relay.example.com');
  assert.equal(after.hasApiKey, true);
  assert.equal(after.customHeaders, '{"x-tenant":"a"}');
  assert.equal(after.note, 'hand-written');
  assert.equal(after.preferredCredentialId, credId);
  assert.equal(after.enabled, true);
  db.close();
});

test('sync does not duplicate or re-enable a disabled harness row', () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');
  const deps = makeDeps(db);
  addCredential(db, 'anthropic', 'https://api.anthropic.com');

  const existing = db.createHarness({
    adapterId: 'claude-code',
    nodeId: 'node-a',
    name: 'Disabled Claude',
    mode: 'sdk',
  });
  db.updateHarness(existing.id, { enabled: false });

  const result = syncManagedSdkHarnesses(deps);
  // Disabled claude-code row is skipped (not duplicated or re-enabled); pi is topped up.
  assert.equal(result.createdIds.length, 1);
  assert.equal(result.skipped, 1);

  const rows = db.listHarnesses();
  assert.equal(rows.length, 2);
  const after = rows.find((h) => h.id === existing.id)!;
  assert.equal(after.enabled, false);
  db.close();
});

/* ------------------------------------------------------------------ *
 * 3) Validation errors surface as HTTP-mappable codes                 *
 * ------------------------------------------------------------------ */

test('resolveOrEnsureHarness rejects unknown adapter / unsupported mode / unknown node', () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');
  const deps = makeDeps(db);
  const credId = addCredential(db, 'anthropic', 'https://api.anthropic.com');

  expectSynthError(
    () => resolveOrEnsureHarness(deps, { adapterId: 'ghost-engine', mode: 'sdk' }),
    400,
    'unknown_adapter',
  );
  expectSynthError(
    () => resolveOrEnsureHarness(deps, { adapterId: 'pi', mode: 'cli', nodeId: 'node-a' }),
    400,
    'unsupported_mode',
  );
  expectSynthError(
    () => resolveOrEnsureHarness(deps, { adapterId: 'claude-code', mode: 'sdk', nodeId: 'node-zzz' }),
    404,
    'node_not_found',
  );
  expectSynthError(
    () =>
      resolveOrEnsureHarness(deps, {
        adapterId: 'claude-code',
        mode: 'sdk',
        nodeId: 'node-a',
        credentialId: 'cred-missing',
      }),
    404,
    'credential_not_found',
  );
  db.close();
});

test('resolveOrEnsureHarness rejects a credential whose protocol cannot serve the adapter', () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');
  const deps = makeDeps(db);
  // anthropic credential, codex adapter (requires openai-responses) => mismatch.
  const credId = addCredential(db, 'anthropic', 'https://api.anthropic.com');

  expectSynthError(
    () =>
      resolveOrEnsureHarness(deps, {
        adapterId: 'codex',
        mode: 'sdk',
        nodeId: 'node-a',
        credentialId: credId,
      }),
    400,
    'credential_protocol_mismatch',
  );
  assert.equal(db.listHarnesses().length, 0);
  db.close();
});

test('resolveOrEnsureHarness auto-picks the local enabled node when none is given', () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-remote', 'remote');
  addNode(db, 'node-local', 'local');
  const deps = makeDeps(db);

  const res = resolveOrEnsureHarness(deps, { adapterId: 'claude-code', mode: 'sdk' });
  assert.equal(res.created, true);
  assert.equal(res.harness.nodeId, 'node-local');
  db.close();
});

/* ------------------------------------------------------------------ *
 * 4) SDK: single credential reuses one harness, many credentials isolate
 * ------------------------------------------------------------------ */

test('SDK with a single compatible credential reuses the default managed harness', () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');
  const deps = makeDeps(db);
  const credId = addCredential(db, 'anthropic', 'https://api.anthropic.com');

  const first = resolveOrEnsureHarness(deps, { adapterId: 'claude-code', mode: 'sdk', nodeId: 'node-a' });
  assert.equal(first.created, true);
  assert.equal(first.harness.mode, 'sdk');
  assert.equal(first.harness.preferredCredentialId ?? null, null);

  // No credentialId -> reuse the same row.
  const second = resolveOrEnsureHarness(deps, { adapterId: 'claude-code', mode: 'sdk', nodeId: 'node-a' });
  assert.equal(second.created, false);
  assert.equal(second.harnessId, first.harnessId);

  // With exactly one covering credential, an explicit credentialId must reuse
  // the default row rather than re-pointing it (which would strand callers).
  const third = resolveOrEnsureHarness(deps, {
    adapterId: 'claude-code',
    mode: 'sdk',
    nodeId: 'node-a',
    credentialId: credId,
  });
  assert.equal(third.created, false);
  assert.equal(third.harnessId, first.harnessId);
  assert.equal(third.harness.preferredCredentialId ?? null, null);
  assert.equal(db.listHarnesses().length, 1);
  db.close();
});

test('SDK with multiple compatible credentials gives each credential its own harness', () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');
  const deps = makeDeps(db);
  const credA = addCredential(db, 'anthropic', 'https://a.example.com', { name: 'A' });
  const credB = addCredential(db, 'anthropic', 'https://b.example.com', { name: 'B' });

  const forA = resolveOrEnsureHarness(deps, {
    adapterId: 'claude-code',
    mode: 'sdk',
    nodeId: 'node-a',
    credentialId: credA,
  });
  const forB = resolveOrEnsureHarness(deps, {
    adapterId: 'claude-code',
    mode: 'sdk',
    nodeId: 'node-a',
    credentialId: credB,
  });

  assert.equal(forA.created, true);
  assert.equal(forB.created, true);
  assert.notEqual(forA.harnessId, forB.harnessId);
  assert.equal(forA.harness.preferredCredentialId, credA);
  assert.equal(forB.harness.preferredCredentialId, credB);

  // Re-requesting each credential must resolve to its own pinned row.
  const againA = resolveOrEnsureHarness(deps, {
    adapterId: 'claude-code',
    mode: 'sdk',
    nodeId: 'node-a',
    credentialId: credA,
  });
  const againB = resolveOrEnsureHarness(deps, {
    adapterId: 'claude-code',
    mode: 'sdk',
    nodeId: 'node-a',
    credentialId: credB,
  });
  assert.equal(againA.created, false);
  assert.equal(againA.harnessId, forA.harnessId);
  assert.equal(againB.created, false);
  assert.equal(againB.harnessId, forB.harnessId);

  // Exactly one harness per credential — no accidental third row.
  const rows = db.listHarnesses();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((h) => h.preferredCredentialId).sort(), [credA, credB].sort());
  db.close();
});

/* ------------------------------------------------------------------ *
 * 5) CLI: lazily created, reused, and updated in place                *
 * ------------------------------------------------------------------ */

test('CLI engine is created on first resolve, reused afterwards, and cliPath updates in place', () => {
  const db = new SuperAgentDb(':memory:');
  addNode(db, 'node-a');
  const deps = makeDeps(db);

  const first = resolveOrEnsureHarness(deps, {
    adapterId: 'antigravity',
    mode: 'cli',
    nodeId: 'node-a',
    cliPath: '/usr/local/bin/agy',
  });
  assert.equal(first.created, true);
  assert.equal(first.harness.mode, 'cli');
  assert.equal(first.harness.cliPath, '/usr/local/bin/agy');
  assert.equal(first.harness.nodeId, 'node-a');
  assert.equal(first.harness.note, '');

  // Same request -> no duplicate, no update.
  const second = resolveOrEnsureHarness(deps, {
    adapterId: 'antigravity',
    mode: 'cli',
    nodeId: 'node-a',
    cliPath: '/usr/local/bin/agy',
  });
  assert.equal(second.created, false);
  assert.equal(second.harnessId, first.harnessId);
  assert.equal(second.harness.cliPath, '/usr/local/bin/agy');

  // A new cliPath updates the existing row in place rather than minting one.
  const third = resolveOrEnsureHarness(deps, {
    adapterId: 'antigravity',
    mode: 'cli',
    nodeId: 'node-a',
    cliPath: '/opt/agy/bin/agy',
  });
  assert.equal(third.created, false);
  assert.equal(third.harnessId, first.harnessId);
  assert.equal(third.harness.cliPath, '/opt/agy/bin/agy');

  // An empty cliPath must not wipe the stored one.
  const fourth = resolveOrEnsureHarness(deps, {
    adapterId: 'antigravity',
    mode: 'cli',
    nodeId: 'node-a',
  });
  assert.equal(fourth.created, false);
  assert.equal(fourth.harness.cliPath, '/opt/agy/bin/agy');

  assert.equal(db.listHarnesses().filter((h) => h.mode === 'cli').length, 1);
  db.close();
});
