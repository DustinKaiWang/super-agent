import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Hono } from 'hono';
import { SuperAgentDb } from '../src/db.js';
import { Orchestrator } from '../src/orchestrator.js';
import { PromptComposer, createMemoryPromptTemplateStorage } from '../src/prompt-composer.js';
import { GoalFileStore } from '../src/goals/goal-files.js';
import { GoalStore } from '../src/goals/goal-store.js';
import { GoalService } from '../src/goals/goal-service.js';
import { createGoalRoutes } from '../src/goals/goal-routes.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeGitRepo(branch: string): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goal-assets-repo-'));
  git(repo, ['init', '-q']);
  git(repo, ['checkout', '-q', '-b', branch]);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Goal Assets Test']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# Goal Assets Test\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'init']);
  return repo;
}

interface TestContext {
  db: SuperAgentDb;
  projectId: string;
  repoPath: string;
  root: string;
  uploadsDir: string;
  goalsDir: string;
  goalStore: GoalStore;
  goalFiles: GoalFileStore;
  service: GoalService;
  app: Hono;
}

function setup(): TestContext {
  const db = new SuperAgentDb(':memory:');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-goal-assets-'));
  const repoPath = makeGitRepo('dev');
  const worktreesRoot = path.join(root, 'worktrees');
  const uploadsDir = path.join(root, 'uploads');
  const goalsDir = path.join(root, 'goals');
  const harness = db.createHarness({ adapterId: 'claude-code', name: 'Claude', mode: 'cli' });
  db.addCustomModel({
    harnessId: harness.id,
    id: 'test-model',
    name: 'Test Model',
    enabled: true,
  });
  const project = db.createProject({
    name: 'Goal Assets Demo',
    repoPath,
    defaultBranch: 'dev',
    commanderHarnessId: harness.id,
    commanderModelId: 'test-model',
  });

  const composer = new PromptComposer(createMemoryPromptTemplateStorage());
  const goalStore = new GoalStore(db.getRawDb());
  const goalFiles = new GoalFileStore(goalsDir);
  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir,
    worktreesRoot,
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => undefined,
    promptComposer: composer,
    goalStore,
  });
  const internals = orchestrator as unknown as {
    harnessManager: { runTurn: () => string; cancelSession: () => void };
  };
  internals.harnessManager.runTurn = () => 'stub_req';
  internals.harnessManager.cancelSession = () => {};

  const service = new GoalService({
    db,
    goalStore,
    goalFiles,
    promptComposer: composer,
    orchestrator,
    worktreesRoot,
    uploadsDir,
    broadcast: () => undefined,
  });
  const app = new Hono();
  app.route('/', createGoalRoutes({ db, goalStore, goalService: service }));

  return {
    db,
    projectId: project.id,
    repoPath,
    root,
    uploadsDir,
    goalsDir,
    goalStore,
    goalFiles,
    service,
    app,
  };
}

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

async function requestJson(
  app: Hono,
  route: string,
  method = 'GET',
  body?: unknown,
): Promise<{ res: Response; json: Record<string, unknown> }> {
  const res = await app.request(route, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { res, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

function goalDirOf(ctx: TestContext, goalId: string): string {
  return path.join(ctx.goalsDir, ctx.projectId, goalId);
}

test('createGoal and PATCH references auto-persist external local files into <goalDir>/references', async () => {
  const ctx = setup();
  const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-agent-agy-'));
  const externalPng = path.join(externalDir, 'design.png');
  fs.writeFileSync(externalPng, PNG_BYTES);
  const externalDoc = path.join(externalDir, 'spec.md');
  fs.writeFileSync(externalDoc, '# 规格\n');

  // In-repo file must stay at its original path (no redundant copy).
  fs.writeFileSync(path.join(ctx.repoPath, 'in-repo.png'), PNG_BYTES);

  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '参考件持久化',
    objective: '外部绝对路径与 file:/// 参考件应自动拷贝',
    phases: [{ id: 'p1', title: '阶段一', objective: '', gateType: 'auto' }],
    references: [
      { path: externalPng, title: '设计稿', note: '只读基准' },
      { path: `file:///${externalDoc.replace(/\\/g, '/').replace(/^\//, '')}`, title: '规格' },
      { path: 'in-repo.png' },
    ],
  });

  assert.equal(goal.references.length, 3);
  const [imgRef, docRef, repoRef] = goal.references;
  assert.match(imgRef.path, /^references\/[0-9a-f]{8}-design\.png$/);
  assert.match(docRef.path, /^references\/[0-9a-f]{8}-spec\.md$/);
  assert.equal(repoRef.path, 'in-repo.png');
  assert.equal(imgRef.note, '只读基准');

  const goalDir = goalDirOf(ctx, goal.id);
  const copiedImg = path.join(goalDir, imgRef.path.split('/').join(path.sep));
  const copiedDoc = path.join(goalDir, docRef.path.split('/').join(path.sep));
  assert.deepEqual(fs.readFileSync(copiedImg), PNG_BYTES);
  assert.equal(fs.readFileSync(copiedDoc, 'utf8'), '# 规格\n');

  // plan.md reference section reflects the persisted relative path.
  const plan = fs.readFileSync(path.join(goalDir, 'plan.md'), 'utf8');
  assert.ok(plan.includes(imgRef.path));
  assert.ok(!plan.includes(externalPng));

  // updateGoal PATCH with the same external source is idempotent (same target).
  const updated = await ctx.service.updateGoal(goal.id, {
    references: [{ path: externalPng, title: '设计稿改名' }],
  });
  assert.equal(updated.references[0].path, imgRef.path);
  const refFiles = fs.readdirSync(path.join(goalDir, 'references'));
  assert.equal(refFiles.filter((name) => name.endsWith('-design.png')).length, 1);
  assert.ok(fs.readFileSync(path.join(goalDir, 'plan.md'), 'utf8').includes(imgRef.path));
});

test('POST /api/goals/:id/references/upload accepts multipart + JSON, infers kind, rejects bad files', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '参考件上传',
    objective: '验证上传接口',
    planMd: '# Plan',
    phases: [{ id: 'p1', title: '阶段一', objective: '', gateType: 'auto' }],
  });

  // JSON upload of an image.
  const jsonRes = await requestJson(
    ctx.app,
    `/api/goals/${goal.id}/references/upload`,
    'POST',
    {
      fileName: 'home-hero.png',
      base64: PNG_BYTES.toString('base64'),
      label: '首页设计',
      note: '仅首页',
    },
  );
  assert.equal(jsonRes.res.status, 201);
  assert.equal(jsonRes.json.ok, true);
  const jsonRef = jsonRes.json.reference as { path: string; kind: string; title?: string; note?: string };
  assert.match(jsonRef.path, /^references\/[0-9a-f]{8}-home-hero\.png$/);
  assert.equal(jsonRef.kind, 'image');
  assert.equal(jsonRef.title, '首页设计');
  assert.equal(jsonRef.note, '仅首页');
  const goalDir = goalDirOf(ctx, goal.id);
  assert.deepEqual(
    fs.readFileSync(path.join(goalDir, jsonRef.path.split('/').join(path.sep))),
    PNG_BYTES,
  );

  // Multipart upload of a document.
  const form = new FormData();
  form.append('file', new File([Buffer.from('# 文档\n')], 'requirements.md', { type: 'text/markdown' }));
  form.append('label', '需求文档');
  form.append('note', '补充说明');
  const mpRes = await ctx.app.request(`/api/goals/${goal.id}/references/upload`, {
    method: 'POST',
    body: form,
  });
  assert.equal(mpRes.status, 201);
  const mpJson = (await mpRes.json()) as {
    ok: boolean;
    reference: { path: string; kind: string; title?: string; note?: string };
    goal: { references: Array<{ path: string; kind: string }> };
  };
  assert.equal(mpJson.ok, true);
  assert.match(mpJson.reference.path, /^references\/[0-9a-f]{8}-requirements\.md$/);
  assert.equal(mpJson.reference.kind, 'document');
  assert.equal(mpJson.reference.title, '需求文档');
  assert.equal(mpJson.reference.note, '补充说明');
  assert.equal(mpJson.goal.references.length, 2);

  // plan.md reference section is synced with both uploads.
  const plan = fs.readFileSync(path.join(goalDir, 'plan.md'), 'utf8');
  assert.ok(plan.includes(jsonRef.path));
  assert.ok(plan.includes(mpJson.reference.path));

  // Reject executable/script suffixes.
  for (const badName of ['malware.exe', 'run.bat', 'x.ps1', 'install.sh', 'lib.dll', 'noext']) {
    const bad = await requestJson(ctx.app, `/api/goals/${goal.id}/references/upload`, 'POST', {
      fileName: badName,
      base64: Buffer.from('MZ').toString('base64'),
    });
    assert.equal(bad.res.status, 400, `expected 400 for ${badName}`);
  }

  // Reject empty content.
  const empty = await requestJson(ctx.app, `/api/goals/${goal.id}/references/upload`, 'POST', {
    fileName: 'empty.png',
    base64: '',
  });
  assert.equal(empty.res.status, 400);

  // Reject oversized content (> 30 MB).
  const huge = await ctx.app.request(`/api/goals/${goal.id}/references/upload`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      fileName: 'huge.png',
      base64: Buffer.alloc(30 * 1024 * 1024 + 1, 1).toString('base64'),
    }),
  });
  assert.equal(huge.status, 413);
});

test('resolveGoalArtifactFile allows controlled temp attachments and blocks arbitrary system paths', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '历史临时附件',
    objective: '验证受控 Temp 放行与越界拒绝',
  });

  // Historical attachment under a controlled `super-agent*` tmp subdir.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-agent-agy-'));
  const attachDir = path.join(tmpDir, 'session-1', 'attachments');
  fs.mkdirSync(attachDir, { recursive: true });
  const attachPng = path.join(attachDir, 'shot.png');
  fs.writeFileSync(attachPng, PNG_BYTES);
  const tmpSvg = path.join(attachDir, 'diagram.svg');
  fs.writeFileSync(tmpSvg, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

  // Absolute path inside controlled tmp prefix is readable.
  const resolvedAbs = ctx.service.resolveGoalArtifactFile(goal.id, attachPng);
  assert.equal(resolvedAbs.contentType, 'image/png');
  assert.equal(resolvedAbs.filePath, path.resolve(attachPng));

  // file:/// URL is normalized and resolved.
  const fileUrl = `file:///${attachPng.replace(/\\/g, '/').replace(/^\//, '')}`;
  const resolvedUrl = ctx.service.resolveGoalArtifactFile(goal.id, fileUrl);
  assert.equal(resolvedUrl.filePath, path.resolve(attachPng));

  // SVG is served with sandboxed-markup flag and route adds strict CSP.
  const svgServed = ctx.service.resolveGoalArtifactFile(goal.id, tmpSvg);
  assert.equal(svgServed.contentType, 'image/svg+xml');
  const svgRes = await ctx.app.request(
    `/api/goals/${goal.id}/artifact?path=${encodeURIComponent(tmpSvg)}`,
  );
  assert.equal(svgRes.status, 200);
  assert.equal(svgRes.headers.get('content-type'), 'image/svg+xml');
  assert.equal(svgRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");

  // Expanded MIME whitelist serves source/doc types as plain text.
  const repoTs = path.join(ctx.repoPath, 'component.tsx');
  fs.writeFileSync(repoTs, 'export const X = () => null;\n');
  const servedTs = ctx.service.resolveGoalArtifactFile(goal.id, 'component.tsx');
  assert.equal(servedTs.contentType, 'text/plain; charset=utf-8');

  // Uncontrolled system path (mkdtemp without `sa-`/`super-agent` prefix) is rejected.
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-assets-'));
  const outsidePng = path.join(outsideDir, 'secret.png');
  fs.writeFileSync(outsidePng, PNG_BYTES);
  assert.throws(
    () => ctx.service.resolveGoalArtifactFile(goal.id, outsidePng),
    (err: unknown) =>
      err instanceof Error && (err as { status?: number }).status === 403,
  );
  const outsideRes = await ctx.app.request(
    `/api/goals/${goal.id}/artifact?path=${encodeURIComponent(outsidePng)}`,
  );
  assert.equal(outsideRes.status, 403);

  // Traversal out of allowed roots stays forbidden.
  assert.throws(
    () => ctx.service.resolveGoalArtifactFile(goal.id, '../../secret.md'),
    (err: unknown) =>
      err instanceof Error && (err as { status?: number }).status === 403,
  );
});

test('goal_write_report persists local/file:///images into reports/assets and rewrites Markdown', async () => {
  const ctx = setup();
  const goal = await ctx.service.createGoal(ctx.projectId, {
    title: '报告图片收口',
    objective: '验证本地图片自动拷贝与路径重写',
    planMd: '# Plan',
  });
  const goalDir = goalDirOf(ctx, goal.id);

  const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-agent-agy-'));
  const externalPng = path.join(externalDir, 'external-shot.png');
  fs.writeFileSync(externalPng, PNG_BYTES);
  const fileUrlPng = path.join(externalDir, 'file-url.png');
  fs.writeFileSync(fileUrlPng, PNG_BYTES);
  const fileUrl = `file:///${fileUrlPng.replace(/\\/g, '/').replace(/^\//, '')}`;
  const repoPng = path.join(ctx.repoPath, 'repo-chart.png');
  fs.writeFileSync(repoPng, PNG_BYTES);

  // Existing nested asset referenced from the report must stay/normalize as assets/sub/...
  const nestedDir = path.join(goalDir, 'reports', 'assets', 'sub');
  fs.mkdirSync(nestedDir, { recursive: true });
  fs.writeFileSync(path.join(nestedDir, 'nested.png'), PNG_BYTES);

  // A persisted reference image referenced as references/<name>.
  const upload = await requestJson(ctx.app, `/api/goals/${goal.id}/references/upload`, 'POST', {
    fileName: 'ref.png',
    base64: PNG_BYTES.toString('base64'),
  });
  const refPath = (upload.json.reference as { path: string }).path;

  const markdown = [
    '# 验收报告',
    '',
    `![外部绝对路径](${externalPng})`,
    `![file URL](${fileUrl} "标题")`,
    '![仓库相对](repo-chart.png)',
    `![持久化参考件](${refPath})`,
    '![已嵌套](reports/assets/sub/nested.png)',
    '![远程图](https://example.com/a.png)',
    '![缺失图](does-not-exist.png)',
    '',
  ].join('\n');

  ctx.service.writeGoalReport(goal.id, markdown);
  const reportPath = path.join(goalDir, 'reports', 'report.md');
  const written = fs.readFileSync(reportPath, 'utf8');

  assert.ok(!written.includes(externalDir));
  assert.doesNotMatch(written, /file:\/\/\//);
  assert.doesNotMatch(written, /\]\(repo-chart\.png\)/);
  assert.doesNotMatch(written, new RegExp(refPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(written, /!\[已嵌套\]\(assets\/sub\/nested\.png\)/);
  assert.match(written, /!\[远程图\]\(https:\/\/example\.com\/a\.png\)/);
  assert.match(written, /!\[缺失图\]\(does-not-exist\.png\)/);
  // Title preserved on rewritten image.
  assert.match(written, /!\[file URL\]\(assets\/[0-9a-f]{8}-file-url\.png "标题"\)/);

  const targets = [...written.matchAll(/!\[[^\]]*\]\((assets\/[^)\s"]+)/g)].map((m) => m[1]);
  const copiedTargets = targets.filter(
    (target) => !target.startsWith('assets/sub/') && target !== refPath,
  );
  assert.equal(copiedTargets.length, 4);
  for (const target of targets) {
    const abs = path.join(goalDir, 'reports', ...target.split('/'));
    assert.equal(fs.statSync(abs).isFile(), true, `missing persisted asset ${target}`);
  }

  // getReport exposes the full recursive asset list and serves nested paths.
  const report = ctx.service.getGoalReport(goal.id);
  assert.ok(report);
  assert.ok(report.assets.includes('assets/sub/nested.png'));
  for (const target of targets) {
    assert.ok(report.assets.includes(target), `assets missing ${target}`);
  }

  const nestedQuery = await ctx.app.request(
    `/api/goals/${goal.id}/report/asset?path=${encodeURIComponent('assets/sub/nested.png')}`,
  );
  assert.equal(nestedQuery.status, 200);
  assert.deepEqual(Buffer.from(await nestedQuery.arrayBuffer()), PNG_BYTES);

  const nestedWildcard = await ctx.app.request(
    `/api/goals/${goal.id}/report/assets/sub/nested.png`,
  );
  assert.equal(nestedWildcard.status, 200);

  const nestedArtifact = await ctx.app.request(
    `/api/goals/${goal.id}/artifact?path=${encodeURIComponent('reports/assets/sub/nested.png')}`,
  );
  assert.equal(nestedArtifact.status, 200);
  assert.equal(nestedArtifact.headers.get('content-type'), 'image/png');

  // Reference files are readable through the report asset route as well.
  const refAsset = await ctx.app.request(
    `/api/goals/${goal.id}/report/asset?path=${encodeURIComponent(refPath)}`,
  );
  assert.equal(refAsset.status, 200);

  // Traversal remains blocked.
  const traversal = await ctx.app.request(
    `/api/goals/${goal.id}/report/asset?path=${encodeURIComponent('assets/../../report.md')}`,
  );
  assert.equal(traversal.status, 404);
});

test('draft blueprint persistence (goal_draft) also copies external reference files', async () => {
  const ctx = setup();
  const commanderSessionId = ctx.db.createSession({
    projectId: ctx.projectId,
    role: 'commander',
    title: 'Commander',
    nodeId: 'local-test',
    harnessId: 'harness-test',
    modelId: 'test-model',
    branch: 'dev',
    baseBranch: 'dev',
    worktreePath: ctx.repoPath,
    permissionLevel: 'workspace-auto',
    status: 'idle',
  }).id;

  const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'super-agent-agy-'));
  const externalPng = path.join(externalDir, 'draft-ref.png');
  fs.writeFileSync(externalPng, PNG_BYTES);

  const res = await requestJson(ctx.app, '/api/internal/mcp/goal/draft', 'POST', {
    commanderSessionId,
    prompt: '带外部参考件的草稿',
    references: [{ path: externalPng, title: '草稿参考' }],
  });
  assert.equal(res.res.status, 200);
  const goal = res.json.goal as { id: string; references: Array<{ path: string }> };
  assert.match(goal.references[0].path, /^references\/[0-9a-f]{8}-draft-ref\.png$/);
  const copied = path.join(goalDirOf(ctx, goal.id), ...goal.references[0].path.split('/'));
  assert.equal(fs.statSync(copied).isFile(), true);
});
