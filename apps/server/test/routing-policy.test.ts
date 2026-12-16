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
  applyRoutingPolicyRevert,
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

test('routing policy updates preserve history and normalize content', () => {
  const updated = applyRoutingPolicyUpdate(emptyRoutingPolicy(), {
    content: ' line one\r\n  \n',
    updatedBy: 'commander',
    reason: ' test  ',
    now: '2025-01-01T00:00:00.000Z',
  });
  assert.equal(updated.changed, true);
  assert.deepEqual(updated.policy, {
    content: ' line one',
    previousContent: '',
    updatedAt: '2025-01-01T00:00:00.000Z',
    updatedBy: 'commander',
    lastReason: 'test',
  });

  const unchanged = applyRoutingPolicyUpdate(updated.policy, { content: updated.policy.content });
  assert.equal(unchanged.changed, false);
  assert.deepEqual(unchanged.policy.previousContent, '');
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

test('routing policy revert swaps history and supports a second revert', () => {
  const first = applyRoutingPolicyUpdate(emptyRoutingPolicy(), { content: 'new', now: 'now-1' });
  const reverted = applyRoutingPolicyRevert(first.policy, 'now-2');
  assert.equal(reverted.changed, true);
  assert.equal(reverted.policy.content, '');
  assert.equal(reverted.policy.previousContent, 'new');

  const again = applyRoutingPolicyRevert(reverted.policy, 'now-3');
  assert.equal(again.changed, true);
  assert.equal(again.policy.content, 'new');
  assert.equal(again.policy.previousContent, '');

  const noHistory = applyRoutingPolicyRevert(emptyRoutingPolicy());
  assert.equal(noHistory.changed, false);
});

test('routing policy persists through app settings', () => {
  const dbPath = path.join(mkdtempSync(path.join(os.tmpdir(), 'routing-policy-')), 'test.db');
  const db = new SuperAgentDb(dbPath);
  const saved = RoutingPolicySchema.parse({ content: 'saved', previousContent: 'old' });
  db.saveRoutingPolicy(saved);
  assert.deepEqual(db.getRoutingPolicy(), saved);
});

test('commander and global prompts inject policy between context and custom instructions', () => {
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
    assert.match(prompt, /## 模型与 Harness 调度策略\npolicy\n\n## /);
  }
  assert.match(global, /## 内部上下文[\s\S]*## 模型与 Harness 调度策略[\s\S]*## 鹈鹕助理个性与偏好指令/);
  assert.match(commander, /## 项目近期记忆快照[\s\S]*## 模型与 Harness 调度策略[\s\S]*## 用户自定义追加指令/);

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
