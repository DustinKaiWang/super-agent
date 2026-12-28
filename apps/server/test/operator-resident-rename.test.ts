import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SuperAgentDb } from '../src/db.ts';
import { Orchestrator } from '../src/orchestrator.ts';

/** Minimal orchestrator + db harness (no engines, no real worktrees). */
function makeOrchestrator(): { db: SuperAgentDb; orchestrator: Orchestrator } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-op-resident-'));
  const db = new SuperAgentDb(':memory:');
  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
  return { db, orchestrator };
}

function makeProject(db: SuperAgentDb): { projectId: string } {
  const project = db.createProject({
    name: 'resident-demo',
    repoPath: fs.mkdtempSync(path.join(os.tmpdir(), 'sa-resident-repo-')),
    defaultBranch: 'main',
    commanderHarnessId: 'claude-code',
    commanderModelId: 'claude-x',
  });
  return { projectId: project.id };
}

function makeOperator(
  db: SuperAgentDb,
  projectId: string,
  overrides: { status?: string; title?: string } = {},
): string {
  const session = db.createSession({
    id: overrides.status === 'running' ? 'op-running-1' : undefined,
    projectId,
    role: 'operator',
    title: overrides.title ?? '整理依赖清单',
    nodeId: 'local-test',
    harnessId: 'claude-code',
    modelId: 'claude-x',
    branch: 'main',
    baseBranch: 'main',
    worktreePath: null,
    permissionLevel: 'workspace-auto',
    status: (overrides.status ?? 'done') as never,
  });
  return session.id;
}

/* ==================== renameSession ==================== */

test('renameSession 修剪标题、持久化并广播更新', () => {
  const { db, orchestrator } = makeOrchestrator();
  const { projectId } = makeProject(db);
  const opId = makeOperator(db, projectId);

  const renamed = orchestrator.renameSession(opId, '  修复登录超时  ');
  assert.equal(renamed.title, '修复登录超时');
  assert.equal(db.getSession(opId)?.title, '修复登录超时');
  // 超 120 字截断
  const long = orchestrator.renameSession(opId, 'x'.repeat(200));
  assert.equal(long.title.length, 120);
});

test('renameSession 空白标题与未知会话均报错', () => {
  const { db, orchestrator } = makeOrchestrator();
  const { projectId } = makeProject(db);
  const opId = makeOperator(db, projectId);
  assert.throws(() => orchestrator.renameSession(opId, '   '));
  assert.throws(() => orchestrator.renameSession('op-not-exist', '新标题'));
});

/* ==================== summarizePinnedOperators ==================== */

test('summarizePinnedOperators 仅返回置顶 Operator 且字段齐全', () => {
  const { db, orchestrator } = makeOrchestrator();
  const { projectId } = makeProject(db);
  const pinnedId = makeOperator(db, projectId, { title: '常驻运维专家' });
  const plainId = makeOperator(db, projectId, { title: '一次性任务' });

  db.updateSessionPinned(pinnedId, true);
  const pinned = orchestrator.summarizePinnedOperators(projectId);
  assert.equal(pinned.length, 1);
  assert.equal(pinned[0].id, pinnedId);
  assert.equal(pinned[0].title, '常驻运维专家');
  assert.equal(pinned[0].status, 'done');
  assert.equal(pinned[0].branch, 'main');
  assert.equal(pinned[0].nodeId, 'local-test');
  assert.equal(typeof pinned[0].updatedAt, 'string');

  // 取消置顶后立即从摘要消失
  db.updateSessionPinned(pinnedId, false);
  assert.equal(orchestrator.summarizePinnedOperators(projectId).length, 0);
  assert.ok(plainId);
});

/* ==================== unpin graceful stop ==================== */

test('取消置顶优雅终止运行中 Operator：置顶清除、状态复位、历史保留且插入 divider', async () => {
  const { db, orchestrator } = makeOrchestrator();
  const { projectId } = makeProject(db);
  const opId = makeOperator(db, projectId, { status: 'running' });
  db.updateSessionPinned(opId, true);

  // 既有对话历史
  const userEv = db.appendSessionEvent({
    sessionId: opId,
    type: 'user_msg',
    payload: { text: '请持续巡检依赖漏洞' },
  });

  const final = await orchestrator.setSessionPinned(opId, false);
  const session = db.getSession(opId);
  assert.ok(session, '取消置顶必须保留会话记录');
  assert.equal(final.pinned, false);
  assert.equal(session.pinned, false);
  assert.equal(session.status, 'idle');

  const events = db.listSessionEvents(opId);
  assert.ok(events.some((e) => e.id === userEv.id), '原历史事件必须保留');
  const divider = events.find(
    (e) => e.type === 'divider' && e.payload.dividerText === '已取消置顶，结束常驻状态',
  );
  assert.ok(divider, '应插入非用户气泡的 divider 事件');
  assert.equal(orchestrator.summarizePinnedOperators(projectId).length, 0);
});

test('对非置顶会话重复取消置顶不追加额外 divider', async () => {
  const { db, orchestrator } = makeOrchestrator();
  const { projectId } = makeProject(db);
  const opId = makeOperator(db, projectId, { status: 'done' });
  db.updateSessionPinned(opId, false);
  await orchestrator.setSessionPinned(opId, false);
  const dividers = db.listSessionEvents(opId).filter((e) => e.type === 'divider');
  assert.equal(dividers.length, 0);
});

/* ==================== cleanupProjectOperators ==================== */

test('cleanupProjectOperators(all_finished)：保护 pinned/running/Commander，清理普通已结束项', async () => {
  const { db, orchestrator } = makeOrchestrator();
  const { projectId } = makeProject(db);
  // Commander（项目内置）+ 各类 Operator
  db.createSession({
    projectId,
    role: 'commander',
    title: 'Commander',
    nodeId: 'local-test',
    harnessId: 'claude-code',
    modelId: 'claude-x',
    branch: 'main',
    baseBranch: 'main',
    permissionLevel: 'workspace-auto',
  });
  const doneId = makeOperator(db, projectId, { title: '已完成任务' });
  const failedId = makeOperator(db, projectId, { title: '失败任务' });
  const runningId = makeOperator(db, projectId, { status: 'running', title: '执行中任务' });
  const pinnedId = makeOperator(db, projectId, { title: '常驻专家' });
  db.updateSessionPinned(pinnedId, true);

  const stats = await orchestrator.cleanupProjectOperators(projectId, 'all_finished');
  assert.deepEqual([...stats.deletedIds].sort(), [doneId, failedId].sort());
  assert.equal(stats.protectedCount, 2);
  assert.ok(!stats.deletedIds.includes(runningId));
  assert.ok(!stats.deletedIds.includes(pinnedId));

  // 数据库层面确认保护项仍在、普通项已删除
  assert.ok(db.getSession(runningId));
  assert.ok(db.getSession(pinnedId));
  assert.ok(db.getSession(pinnedId)?.pinned === true);
  assert.equal(db.getSession(doneId), null);
  assert.equal(db.getSession(failedId), null);
});

test('cleanupProjectOperators(auto)：少于 50 条且不超期时不清理任何会话', async () => {
  const { db, orchestrator } = makeOrchestrator();
  const { projectId } = makeProject(db);
  const ids = Array.from({ length: 5 }, () => makeOperator(db, projectId));
  const stats = await orchestrator.cleanupProjectOperators(projectId, 'auto');
  assert.equal(stats.deletedCount, 0);
  assert.equal(stats.protectedCount, 0);
  assert.equal(stats.keptCount, 5);
  assert.ok(ids.every((id) => db.getSession(id)));
});

test('cleanupProjectOperators 未知项目返回空统计且不抛错', async () => {
  const { orchestrator } = makeOrchestrator();
  const stats = await orchestrator.cleanupProjectOperators('proj-not-exist', 'all_finished');
  assert.equal(stats.deletedCount, 0);
});
