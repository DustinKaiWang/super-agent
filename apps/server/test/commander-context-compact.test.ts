import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  COMMANDER_COMPACT_SAFETY_RATIO,
  COMMANDER_COMPACT_SETTING_KEY,
  COMMANDER_COMPACT_THRESHOLDS,
  formatAutoCompactOverrideK,
  parseCommanderCompactLevel,
  resolveCommanderCompactThreshold,
  resolveEffectiveCommanderCompactLevel,
} from '../src/context-compact.ts';
import { SuperAgentDb } from '../src/db.ts';

test('compact thresholds expose standard, large and xlarge tiers plus safety ratio', () => {
  assert.deepEqual(COMMANDER_COMPACT_THRESHOLDS, {
    standard: 120_000,
    large: 256_000,
    xlarge: 512_000,
  });
  assert.equal(COMMANDER_COMPACT_SAFETY_RATIO, 0.85);
  assert.equal(COMMANDER_COMPACT_SETTING_KEY, 'commander_context_compact_level');
});

test('parseCommanderCompactLevel accepts valid values and rejects invalid ones', () => {
  assert.equal(parseCommanderCompactLevel('standard'), 'standard');
  assert.equal(parseCommanderCompactLevel('large'), 'large');
  assert.equal(parseCommanderCompactLevel('xlarge'), 'xlarge');
  assert.equal(parseCommanderCompactLevel('max'), 'max');
  assert.equal(parseCommanderCompactLevel('bogus'), null);
  assert.equal(parseCommanderCompactLevel(''), null);
  assert.equal(parseCommanderCompactLevel(null), null);
  assert.equal(parseCommanderCompactLevel(undefined), null);
  assert.equal(parseCommanderCompactLevel(42), null);
});

test('resolveEffectiveCommanderCompactLevel prefers session then global then large', () => {
  assert.equal(resolveEffectiveCommanderCompactLevel('max', 'standard'), 'max');
  assert.equal(resolveEffectiveCommanderCompactLevel(null, 'standard'), 'standard');
  assert.equal(resolveEffectiveCommanderCompactLevel(undefined, 'max'), 'max');
  assert.equal(resolveEffectiveCommanderCompactLevel(null, null), 'large');
  assert.equal(resolveEffectiveCommanderCompactLevel(undefined, undefined), 'large');
});

test('resolveCommanderCompactThreshold applies tier thresholds without a known limit', () => {
  assert.equal(resolveCommanderCompactThreshold({ level: 'standard', contextLimit: null }), 120_000);
  assert.equal(resolveCommanderCompactThreshold({ level: 'large', contextLimit: null }), 256_000);
  assert.equal(resolveCommanderCompactThreshold({ level: 'xlarge', contextLimit: null }), 512_000);
  assert.equal(resolveCommanderCompactThreshold({ level: 'max', contextLimit: null }), 256_000);
  assert.equal(resolveCommanderCompactThreshold({ level: 'standard' }), 120_000);
  assert.equal(resolveCommanderCompactThreshold({ level: 'large', contextLimit: 0 }), 256_000);
  assert.equal(resolveCommanderCompactThreshold({ level: 'max', contextLimit: -1 }), 256_000);
  assert.equal(resolveCommanderCompactThreshold({ level: 'max', contextLimit: Number.NaN }), 256_000);
});

test('resolveCommanderCompactThreshold caps at 85% of known context limits', () => {
  assert.equal(resolveCommanderCompactThreshold({ level: 'standard', contextLimit: 128_000 }), 108_800);
  assert.equal(resolveCommanderCompactThreshold({ level: 'large', contextLimit: 128_000 }), 108_800);
  assert.equal(resolveCommanderCompactThreshold({ level: 'max', contextLimit: 128_000 }), 108_800);

  assert.equal(resolveCommanderCompactThreshold({ level: 'standard', contextLimit: 200_000 }), 120_000);
  assert.equal(resolveCommanderCompactThreshold({ level: 'large', contextLimit: 200_000 }), 170_000);
  assert.equal(resolveCommanderCompactThreshold({ level: 'xlarge', contextLimit: 200_000 }), 170_000);
  assert.equal(resolveCommanderCompactThreshold({ level: 'max', contextLimit: 200_000 }), 170_000);

  assert.equal(resolveCommanderCompactThreshold({ level: 'standard', contextLimit: 1_000_000 }), 120_000);
  assert.equal(resolveCommanderCompactThreshold({ level: 'large', contextLimit: 1_000_000 }), 256_000);
  assert.equal(resolveCommanderCompactThreshold({ level: 'xlarge', contextLimit: 1_000_000 }), 512_000);
  assert.equal(resolveCommanderCompactThreshold({ level: 'max', contextLimit: 1_000_000 }), 850_000);

  assert.equal(resolveCommanderCompactThreshold({ level: 'max', contextLimit: 1 }), 1);
});

test('formatAutoCompactOverrideK formats tokens as K with a one-K floor', () => {
  assert.equal(formatAutoCompactOverrideK(256_000), '256K');
  assert.equal(formatAutoCompactOverrideK(170_000), '170K');
  assert.equal(formatAutoCompactOverrideK(108_800), '108K');
  assert.equal(formatAutoCompactOverrideK(999), '1K');
  assert.equal(formatAutoCompactOverrideK(0), '1K');
  assert.equal(formatAutoCompactOverrideK(-5), '1K');
});

test('database stores, clears, and persists session compact level', () => {
  const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-compact-level-'));
  const dbPath = path.join(repoPath, 'test.db');
  let db = new SuperAgentDb(dbPath);
  try {
    const project = db.createProject({ name: 'compact-level', repoPath });
    const session = db.createSession({
      projectId: project.id,
      role: 'commander',
      title: 'compact level',
      nodeId: 'node-a',
      harnessId: 'claude-code',
      modelId: 'claude-sonnet-4',
      branch: 'main',
      baseBranch: 'main',
      permissionLevel: 'workspace-auto',
    });

    assert.equal(db.getSession(session.id)!.contextCompactLevel, null);

    db.updateSession(session.id, { contextCompactLevel: 'standard' });
    assert.equal(db.getSession(session.id)!.contextCompactLevel, 'standard');

    db.updateSession(session.id, { contextCompactLevel: 'xlarge' });
    assert.equal(db.getSession(session.id)!.contextCompactLevel, 'xlarge');

    db.updateSession(session.id, { contextCompactLevel: 'max' });
    assert.equal(db.getSession(session.id)!.contextCompactLevel, 'max');

    db.updateSession(session.id, { title: 'still max' });
    assert.equal(db.getSession(session.id)!.contextCompactLevel, 'max');

    db.updateSession(session.id, { contextCompactLevel: null });
    assert.equal(db.getSession(session.id)!.contextCompactLevel, null);

    db.updateSession(session.id, { contextCompactLevel: 'large' });
    db.close();
    db = new SuperAgentDb(dbPath);
    assert.equal(db.getSession(session.id)!.contextCompactLevel, 'large');
  } finally {
    db.close();
    fs.rmSync(repoPath, { recursive: true, force: true });
  }
});

test('global compact level setting is round-tripped through app_settings', () => {
  const db = new SuperAgentDb(':memory:');
  try {
    assert.equal(parseCommanderCompactLevel(db.getSetting(COMMANDER_COMPACT_SETTING_KEY)), null);
    db.setSetting(COMMANDER_COMPACT_SETTING_KEY, 'standard');
    assert.equal(
      parseCommanderCompactLevel(db.getSetting(COMMANDER_COMPACT_SETTING_KEY)),
      'standard',
    );
    db.setSetting(COMMANDER_COMPACT_SETTING_KEY, 'xlarge');
    assert.equal(
      parseCommanderCompactLevel(db.getSetting(COMMANDER_COMPACT_SETTING_KEY)),
      'xlarge',
    );
  } finally {
    db.close();
  }
});
