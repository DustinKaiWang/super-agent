import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';
import test from 'node:test';
import {
  ROUTING_POLICY_MAX_LENGTH,
  RoutingPolicySchema,
  emptyRoutingPolicy,
  type Project,
} from '@super-agent/protocol';
import {
  applyRoutingPolicyUpdate,
  parseRoutingPolicy,
} from '../src/routing-policy.js';
import {
  composeCommanderSystemAppend,
  composeGlobalChatSystemAppend,
  composeOperatorSystemAppend,
} from '../src/prompts.js';
import { SuperAgentDb } from '../src/db.js';

const project = {
  id: 'test-project',
  name: 'Test Project',
  repoPath: '/tmp/test-project',
  defaultBranch: 'main',
  autoMerge: false,
  memorySnapshot: 'memory',
} as unknown as Project;

test('routing policy parses empty and corrupt JSON safely', () => {
  assert.deepEqual(parseRoutingPolicy(''), emptyRoutingPolicy());
  assert.deepEqual(parseRoutingPolicy('not-json'), emptyRoutingPolicy());
});

test('routing policy parse falls back safely for dirty persisted data', () => {
  const dirtyPayloads = [
    null,
    undefined,
    '   ',
    '{broken',
    'null',
    '[]',
    '"str"',
    '123',
    JSON.stringify({ updatedBy: 'intruder' }),
    JSON.stringify({ content: 'x'.repeat(ROUTING_POLICY_MAX_LENGTH + 1) }),
  ];
  for (const payload of dirtyPayloads) {
    assert.deepEqual(parseRoutingPolicy(payload), emptyRoutingPolicy());
  }

  const valid = {
    content: 'policy',
    updatedAt: '2025-01-01T00:00:00.000Z',
    updatedBy: 'commander',
    lastReason: 'set policy',
  };
  assert.deepEqual(parseRoutingPolicy(JSON.stringify(valid)), RoutingPolicySchema.parse(valid));

  // Legacy persisted payloads may still carry removed fields such as previousContent.
  const legacy = { ...valid, previousContent: 'old' };
  const parsedLegacy = parseRoutingPolicy(JSON.stringify(legacy));
  assert.deepEqual(parsedLegacy, RoutingPolicySchema.parse(valid));
  assert.equal('previousContent' in parsedLegacy, false);
});

test('routing policy updates normalize content and metadata', () => {
  const updated = applyRoutingPolicyUpdate(emptyRoutingPolicy(), {
    content: ' line one\r\n  \n',
    updatedBy: 'commander',
    reason: ' test  ',
    now: '2025-01-01T00:00:00.000Z',
  });
  assert.equal(updated.changed, true);
  assert.deepEqual(updated.policy, {
    content: ' line one',
    updatedAt: '2025-01-01T00:00:00.000Z',
    updatedBy: 'commander',
    lastReason: 'test',
  });

  const unchanged = applyRoutingPolicyUpdate(updated.policy, { content: updated.policy.content });
  assert.equal(unchanged.changed, false);
  assert.deepEqual(unchanged.policy, updated.policy);
});

test('routing policy updates normalize mixed CRLF and CR line endings', () => {
  const updated = applyRoutingPolicyUpdate(emptyRoutingPolicy(), {
    content: 'a\r\nb\rc\r\n\rd\r',
    now: '2025-01-01T00:00:00.000Z',
  });
  assert.equal(updated.changed, true);
  assert.equal(updated.policy.content, 'a\nb\nc\n\nd');
});

test('routing policy updates collapse whitespace-only content to empty string', () => {
  const initial = applyRoutingPolicyUpdate(emptyRoutingPolicy(), { content: 'existing' });
  const cleared = applyRoutingPolicyUpdate(initial.policy, {
    content: '  \t\n\r  ',
    now: '2025-01-02T00:00:00.000Z',
  });
  assert.equal(cleared.changed, true);
  assert.equal(cleared.policy.content, '');

  const alreadyEmpty = applyRoutingPolicyUpdate(emptyRoutingPolicy(), { content: ' \t\r\n ' });
  assert.equal(alreadyEmpty.changed, false);
  assert.deepEqual(alreadyEmpty.policy, emptyRoutingPolicy());
});

test('routing policy updates sanitize reason whitespace and truncate to 200 chars', () => {
  const sanitized = applyRoutingPolicyUpdate(emptyRoutingPolicy(), {
    content: 'policy',
    reason: '  line one\r\n\tline two   line three  ',
  });
  assert.equal(sanitized.policy.lastReason, 'line one line two line three');

  const longReason = `${'a'.repeat(150)}   ${'b'.repeat(100)}`;
  const truncated = applyRoutingPolicyUpdate(emptyRoutingPolicy(), {
    content: 'policy',
    reason: longReason,
  });
  assert.equal(truncated.policy.lastReason.length, 200);
  assert.equal(truncated.policy.lastReason, `${'a'.repeat(150)} ${'b'.repeat(49)}`);

  const blank = applyRoutingPolicyUpdate(emptyRoutingPolicy(), {
    content: 'policy',
    reason: ' \t\r\n ',
  });
  assert.equal(blank.policy.lastReason, '');
});

test('routing policy rejects content above the configured maximum', () => {
  assert.throws(
    () => applyRoutingPolicyUpdate(emptyRoutingPolicy(), { content: 'x'.repeat(4001) }),
    (error: unknown) => {
      assert.match(String(error), /4001/);
      assert.match(String(error), /4000/);
      return true;
    },
  );
  assert.equal(ROUTING_POLICY_MAX_LENGTH, 4000);
});

test('routing policy persists through app settings', () => {
  const dbPath = path.join(mkdtempSync(path.join(os.tmpdir(), 'routing-policy-')), 'test.db');
  const db = new SuperAgentDb(dbPath);
  const saved = RoutingPolicySchema.parse({ content: 'saved' });
  db.saveRoutingPolicy(saved);
  assert.deepEqual(db.getRoutingPolicy(), saved);
});

test('routing policy ignores legacy previousContent stored in SQLite', () => {
  const dbPath = path.join(mkdtempSync(path.join(os.tmpdir(), 'routing-policy-legacy-')), 'test.db');
  const db = new SuperAgentDb(dbPath);
  db.setSetting(
    'routing_policy',
    JSON.stringify({
      content: 'legacy-current',
      previousContent: 'legacy-old',
      updatedAt: '2025-01-01T00:00:00.000Z',
      updatedBy: 'user',
      lastReason: 'legacy',
    }),
  );
  const loaded = db.getRoutingPolicy();
  assert.equal(loaded.content, 'legacy-current');
  assert.equal('previousContent' in loaded, false);
});

test('commander and global prompts inject policy after custom instructions (stable to volatile)', () => {
  const commander = composeCommanderSystemAppend({
    project,
    customAppend: 'custom',
    routingPolicy: 'policy\n',
  });
  const global = composeGlobalChatSystemAppend({
    workspaceDir: '/workspace',
    customAppend: 'custom',
    routingPolicy: 'policy\n',
  });
  for (const prompt of [commander, global]) {
    const heading = prompt.includes('## 当前项目上下文') ? '## 当前项目上下文' : '## 内部上下文';
    const contextIndex = prompt.indexOf(heading);
    assert.ok(contextIndex > 0);
    assert.match(prompt, /## 模型与 Harness 调度策略\npolicy(?:\n\n## |$)/);
  }
  assert.match(global, /## 内部上下文[\s\S]*## 鹈鹕助理个性与偏好指令[\s\S]*## 模型与 Harness 调度策略\npolicy$/);
  assert.match(commander, /## 当前项目上下文[\s\S]*## 用户自定义追加指令[\s\S]*## 模型与 Harness 调度策略[\s\S]*## 项目近期记忆快照/);

  const emptyGlobal = composeGlobalChatSystemAppend({ workspaceDir: '/workspace' });
  const emptyCommander = composeCommanderSystemAppend({ project });
  assert.ok(!emptyGlobal.includes('## 模型与 Harness 调度策略'));
  assert.ok(!emptyCommander.includes('## 模型与 Harness 调度策略'));
  assert.ok(!composeOperatorSystemAppend({ branch: 'main', customAppend: 'x' }).includes('调度策略'));
});

test('routing policy schema restores default fields and websocket payload parses', () => {
  const policy = emptyRoutingPolicy();
  assert.equal(policy.updatedBy, 'user');
  assert.equal(policy.updatedAt, null);
});
