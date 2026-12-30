import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { GLOBAL_PROJECT_ID } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import { COMMANDER_BASE_PROMPT, GLOBAL_CHAT_BASE_PROMPT } from '../src/prompts.ts';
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

test('GLOBAL_CHAT_BASE_PROMPT stays concise and follows the three-part architecture', () => {
  // Guard against unbounded prompt growth; cap raised 1000 -> 1050 for the project-question
  // boundary rule, then 1050 -> 1220 for the delivery-persistence rule.
  assert.ok(
    GLOBAL_CHAT_BASE_PROMPT.length <= 1220,
    `GLOBAL_CHAT_BASE_PROMPT too long: ${GLOBAL_CHAT_BASE_PROMPT.length} chars`,
  );
  assert.ok(GLOBAL_CHAT_BASE_PROMPT.length >= 750, 'GLOBAL_CHAT_BASE_PROMPT unexpectedly truncated');

  const sections = ['核心原则：', '协作与硬契约：'];
  let lastIndex = -1;
  for (const section of sections) {
    const index = GLOBAL_CHAT_BASE_PROMPT.indexOf(section);
    assert.ok(index > lastIndex, `missing or out-of-order section: ${section}`);
    lastIndex = index;
  }

  assert.match(GLOBAL_CHAT_BASE_PROMPT, /「鹈鹕助理」（Pelican Assistant）/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /高成本强模型/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /私人总管与总调度/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /省 Token/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /算力分层、省 Token/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /算力分层/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /意图判断/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /方案收敛/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /派单编排/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /验收汇报/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /交给便宜的 Operator 异步完成/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /单张附件除外/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /干练有品味/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /不复述规则/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /不亲自/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /也不亲自顺手核对/);
});

test('GLOBAL_CHAT_BASE_PROMPT guards dispatch boundaries, tools, and privacy', () => {
  const anchors = [
    '`list_nodes_and_capabilities`',
    '`dispatch_operator`',
    '`inspect_operator`',
    '`send_to_operator`',
    '`stop_operator`',
    '`list_projects_metadata`',
    '`inspect_project_commander`',
    '`dispatch_to_project_commander`',
    '`userConfirmed: true`',
    '严禁用宿主内置子代理替代 Operator',
    '「目标项目 + 拟转交事项」',
  ];
  for (const anchor of anchors) {
    assert.ok(GLOBAL_CHAT_BASE_PROMPT.includes(anchor), `missing Pelican contract: ${anchor}`);
  }

  assert.match(GLOBAL_CHAT_BASE_PROMPT, /派单前查 `list_nodes_and_capabilities`/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /派本机/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /其余优先远端/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /派出后简报收尾/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /回执后用 `inspect_operator` 验收/);

  assert.match(GLOBAL_CHAT_BASE_PROMPT, /非项目通用任务在独立目录处理/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /不建\/合分支/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /不擅动任何项目仓库/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /获用户明确同意（回复 `1\/2\/3` 或点击确认按钮即算同意，绝不二次确认）后，带 `userConfirmed: true` 调 `dispatch_to_project_commander`/);

  assert.match(GLOBAL_CHAT_BASE_PROMPT, /凭路径和元信息匹配/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /不擅自逐张看图/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /难定位时先列候选/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /获授权再交 Operator 识别/);
});

test('GLOBAL_CHAT_BASE_PROMPT forbids answering project-specific questions without the project Commander', () => {
  assert.match(
    GLOBAL_CHAT_BASE_PROMPT,
    /凡涉及具体项目的技术、架构、现状问答或方案选型/,
    'must cover project-specific technical/plan/architecture/status questions',
  );
  for (const scope of ['技术', '架构', '现状问答', '方案选型']) {
    assert.ok(
      GLOBAL_CHAT_BASE_PROMPT.includes(scope),
      `project-question boundary missing scope: ${scope}`,
    );
  }
  assert.match(
    GLOBAL_CHAT_BASE_PROMPT,
    /严禁凭印象猜测或自作主张作答/,
    'Pelican must not guess or answer on its own for project-specific questions',
  );
  assert.match(
    GLOBAL_CHAT_BASE_PROMPT,
    /必须定位到对应项目并转交该项目 Commander 据真实代码作答/,
    'project-specific questions must be routed to the target project Commander',
  );
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /你只做准确转达/);
});

test('GLOBAL_CHAT_BASE_PROMPT guards decision, Feishu, and routing hard contracts', () => {
  const anchors = [
    '主动帮用户收敛',
    '先亮 `[推荐]` 与取舍',
    '少抛开放反问',
    '**待决策**',
    '1. ... [推荐]',
    '2. ...',
    '3. ...',
    '1/2/3',
    '[系统事件 · 来自项目「…」Commander 的进展回执]',
    '绝不二次确认',
    '[[confirm:确认转交|取消]]',
    '`|` 分隔',
    '最多 4 个短按钮',
    '[[send-file:/绝对路径/文件名]]',
    '≤30MB',
    "routing_policy(action: 'get')",
    '增量 `set`',
    '不要因单次偶发抖动改策略',
  ];
  for (const anchor of anchors) {
    assert.ok(GLOBAL_CHAT_BASE_PROMPT.includes(anchor), `missing Pelican hard contract: ${anchor}`);
  }
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /先亮 `\[推荐\]` 与取舍/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /回复 `1\/2\/3` 或点击确认按钮即算同意/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /带 `userConfirmed: true` 调 `dispatch_to_project_commander`/);
});

test('GLOBAL_CHAT_BASE_PROMPT routes delivered files to the user download directory', () => {
  // Deliverables must land somewhere the user can open directly, not in a temp workspace.
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /替用户省事与隐私克制/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /优先放到用户指定目录/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /未指定则直落系统下载目录/);
  assert.ok(
    GLOBAL_CHAT_BASE_PROMPT.includes("C:\\Users\\<用户>\\Downloads"),
    "must name the Windows download directory",
  );
  assert.ok(
    GLOBAL_CHAT_BASE_PROMPT.includes("~/Downloads"),
    "must name the macOS/Linux download directory",
  );
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /避免静默覆盖/);
  assert.match(GLOBAL_CHAT_BASE_PROMPT, /写前避免静默覆盖并回报完整路径/);
});

test('COMMANDER_BASE_PROMPT forbids operating the built-in browser in person', () => {
  assert.match(
    COMMANDER_BASE_PROMPT,
    /写代码、改文件、跑命令、操作浏览器、跨文件翻源码与大范围摸底，全部交给对应节点的 Operator/,
  );
  assert.match(
    COMMANDER_BASE_PROMPT,
    /查代码或定位行号派轻量只读 `writeAccess: 'readonly'` 快模型先带回结论与行号/,
  );
});
