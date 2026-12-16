import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { GLOBAL_PROJECT_ID } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import { GLOBAL_CHAT_BASE_PROMPT } from '../src/prompts.ts';
import { extractProjectSummary } from '../src/project-meta.ts';
import { Orchestrator } from '../src/orchestrator.ts';

function makeOrchestrator(db: SuperAgentDb): Orchestrator {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-global-'));
  return new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir: path.join(root, 'uploads'),
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
}

function makeDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('ensureGlobalProject is idempotent, hidden from listProjects, and undeletable', () => {
  const db = new SuperAgentDb(':memory:');
  const workspace = makeDir('sa-global-ws-');

  const first = db.ensureGlobalProject(workspace);
  const second = db.ensureGlobalProject(workspace);

  assert.equal(first.id, GLOBAL_PROJECT_ID);
  assert.equal(second.id, first.id, 'second ensure must return the same project');
  assert.equal(first.name, '鹈鹕');
  assert.equal(first.repoPath, workspace);
  assert.equal(first.isGlobal, true);
  assert.equal(first.defaultBranch, '');
  db.updateProject(GLOBAL_PROJECT_ID, { name: '全局对话' });
  assert.equal(db.ensureGlobalProject(workspace).name, '鹈鹕', 'legacy default name migrates');

  const renamed = db.updateProject(GLOBAL_PROJECT_ID, { name: '我的助理' })!;
  assert.equal(db.ensureGlobalProject(workspace).name, renamed.name, 'user-renamed projects stay intact');

  // The built-in project must never leak into the normal project list.
  assert.equal(db.listProjects().length, 0, 'global project must not appear in listProjects()');

  // A Commander session is guaranteed to exist for dispatch.
  const commander = db.getCommanderSession(GLOBAL_PROJECT_ID);
  assert.ok(commander, 'global project must have a commander session');
  assert.equal(commander!.projectId, GLOBAL_PROJECT_ID);

  // Deleting it is a no-op: the record survives.
  db.deleteProject(GLOBAL_PROJECT_ID);
  assert.ok(db.getGlobalProject(), 'global project must not be deletable');
});

test('extractProjectSummary reads package.json description/name and README paragraph', () => {
  const repo = makeDir('sa-meta-');
  fs.writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify({ name: '@demo/widget', description: '  一个用于演示的示例项目，覆盖摘要提炼  ' }),
    'utf8',
  );

  const fromPkg = extractProjectSummary(repo);
  assert.ok(fromPkg.summary, 'summary should be derived from package.json description');
  assert.match(fromPkg.summary!, /演示的示例项目/);
  assert.ok(fromPkg.summary!.length <= 121, 'summary must be capped around 120 chars');
  assert.ok(fromPkg.aliases.includes('@demo/widget'), 'package name must be an alias');
  assert.ok(fromPkg.aliases.includes(path.basename(repo)), 'dir name must be an alias');

  // README-first-paragraph fallback when there is no description.
  const repo2 = makeDir('sa-meta-readme-');
  fs.writeFileSync(
    path.join(repo2, 'README.md'),
    ['# 标题', '', '这是 README 的第一段简介，用来作为项目摘要。', '', '第二段不应被使用。'].join('\n'),
    'utf8',
  );
  const fromReadme = extractProjectSummary(repo2);
  assert.equal(fromReadme.summary, '这是 README 的第一段简介，用来作为项目摘要。');

  // Missing directory/files must silently yield null without throwing.
  const empty = extractProjectSummary(path.join(repo, 'does-not-exist'));
  assert.equal(empty.summary, null);
});

test('dispatch_to_project_commander is hard-blocked without userConfirmed and enqueues when confirmed', async () => {
  const db = new SuperAgentDb(':memory:');
  const orchestrator = makeOrchestrator(db);
  const repo = makeDir('sa-dispatch-repo-');
  const project = await orchestrator.createProject({ name: 'demo', repoPath: repo });
  const commander = db.getCommanderSession(project.id);
  assert.ok(commander, 'created project must have a commander session');

  // Missing / false userConfirmed must be rejected at the server layer.
  await assert.rejects(
    () => orchestrator.dispatchToProjectCommander(project.id, 'hi'),
    /用户明确确认/,
  );
  await assert.rejects(
    () => orchestrator.dispatchToProjectCommander(project.id, 'hi', { userConfirmed: false }),
    /用户明确确认/,
  );

  // Global project itself can never be a dispatch target.
  db.ensureGlobalProject(makeDir('sa-dispatch-ws-'));
  await assert.rejects(
    () => orchestrator.dispatchToProjectCommander(GLOBAL_PROJECT_ID, 'hi', { userConfirmed: true }),
    /全局对话自身/,
  );

  // Simulate a busy Commander so the confirmed dispatch is queued, not executed.
  db.updateSession(commander!.id, { status: 'running' });

  const result = await orchestrator.dispatchToProjectCommander(project.id, '请修复登录页的空指针', {
    userConfirmed: true,
  });
  assert.equal(result.projectId, project.id);
  assert.equal(result.projectName, project.name);
  assert.equal(result.commanderSessionId, commander!.id);
  assert.equal(result.queued, true, 'busy commander must queue the dispatch');

  const queue = orchestrator.getSessionQueue(commander!.id);
  assert.equal(queue.length, 1);
  assert.equal(queue[0].text, '请修复登录页的空指针');
});

test('GLOBAL_CHAT_BASE_PROMPT states the confirmed-dispatch rule', () => {
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /鹈鹕/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /list_projects_metadata/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /dispatch_to_project_commander/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /userConfirmed: true/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /明确同意/);
});

test('GLOBAL_CHAT_BASE_PROMPT states local file and image search rules', () => {
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /本地文件与图片检索规范/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /默认仅按文件名与路径匹配/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /元信息/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /禁止.*逐张读取图片内容/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /先向用户列出候选文件名或目录概况请求确认/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /仅在用户明确授权['"“]看图识别['"”]后.*读取图片内容/);
});

test('GLOBAL_CHAT_BASE_PROMPT states decision-making upgrade rules', () => {
  // 1. Commander-level decision mindset with explicit recommendation.
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /决策心法/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /主动收敛方案/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /推荐倾向/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /\[推荐\]/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /直言风险与取舍/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /避免开放式反问/);

  // 2. Unified numeric options under **待决策**, cross-project handoff details in one shot.
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /\*\*待决策\*\*/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /1 \/ 2 \/ 3/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /1\. \.\.\. \[推荐\]/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /2\. \.\.\./);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /3\. \.\.\./);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /目标项目 \+ 拟转交事项/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /快捷决策按钮/);

  // 3. One-step decision, no second confirmation.
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /一步拍板、禁止二次确认/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /点击对应选项按钮即视作明确同意/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /可直接传 `userConfirmed: true`/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /严禁再反问/);

  // 4. Feishu confirm directive syntax matching feishu-card.ts.
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /\[\[confirm:确认转交\|取消\]\]/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /竖线分隔/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /最多 4 个短按钮/);
});
