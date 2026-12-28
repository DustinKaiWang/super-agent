import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { FileAttachment, NodeMetrics, NodeSpecs } from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.ts';
import { Orchestrator } from '../src/orchestrator.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));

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

const USAGE = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: null };

interface CapturedTurn {
  prompt: string;
}

function makeOrchestrator(
  db: SuperAgentDb,
  uploadsDir: string,
): { orchestrator: Orchestrator; turns: CapturedTurn[] } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-files-'));
  const orchestrator = new Orchestrator({
    db,
    harnessesRoot: path.join(root, 'harnesses'),
    uploadsDir,
    worktreesRoot: path.join(root, 'worktrees'),
    apiBaseUrl: 'http://127.0.0.1:1',
    broadcast: () => {},
  });
  const turns: CapturedTurn[] = [];
  const internal = orchestrator as unknown as {
    harnessManager: {
      runTurn: (input: { prompt: string }) => string;
      cancelSession: () => void;
      compactSession: () => Promise<unknown>;
    };
  };
  internal.harnessManager.runTurn = (input) => {
    turns.push({ prompt: input.prompt });
    return 'stub_req';
  };
  internal.harnessManager.cancelSession = () => {};
  return { orchestrator, turns };
}

function handleHarnessEvent(orchestrator: Orchestrator) {
  return (
    orchestrator as unknown as {
      handleHarnessEvent: (harnessId: string, event: unknown) => Promise<void>;
    }
  ).handleHarnessEvent.bind(orchestrator);
}

function turnCompleted(sessionId: string, text: string) {
  return {
    type: 'turn_completed' as const,
    sessionId,
    providerSessionId: 'ps_after',
    text,
    summary: text,
    usage: USAGE,
  };
}

async function setup() {
  const db = new SuperAgentDb(':memory:');
  db.upsertNode({ id: 'node-a', name: 'node-a', status: 'online', specs: SPECS, metrics: METRICS });
  const uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-files-uploads-'));
  const { orchestrator, turns } = makeOrchestrator(db, uploadsDir);
  db.createHarness({ adapterId: 'claude-code', nodeId: 'node-a', name: 'Claude' });
  const project = await orchestrator.createProject({
    name: 'demo',
    repoPath: fs.mkdtempSync(path.join(os.tmpdir(), 'sa-files-repo-')),
  });
  const session = orchestrator.createCommanderSession(project.id);
  return { db, orchestrator, project, session, uploadsDir, turns };
}

function makeFile(uploadsDir: string, name: string, content: string): FileAttachment {
  const dir = path.join(uploadsDir, 'files', 'proj_x');
  fs.mkdirSync(dir, { recursive: true });
  const storedName = `abc_123456_${name}`;
  const absPath = path.join(dir, storedName);
  fs.writeFileSync(absPath, content);
  return {
    id: `file_${name}`,
    name,
    mimeType: 'text/plain',
    size: 0, // deliberately wrong: orchestrator must re-stat from disk
    path: absPath,
    storedName,
    projectScope: 'proj_x',
    url: `/api/uploads/file/proj_x/${storedName}`,
  };
}

test('files are injected into the engine prompt but user_msg keeps the clean raw text', async () => {
  const { db, orchestrator, session, uploadsDir, turns } = await setup();
  const file = makeFile(uploadsDir, 'report.txt', 'hello world');

  await orchestrator.sendUserMessage(session.id, '帮我看看这个文件', undefined, { files: [file] });

  assert.equal(turns.length, 1);
  const prompt = turns[0].prompt;
  assert.ok(prompt.includes(file.path), 'engine prompt must carry the absolute path');
  assert.ok(prompt.includes('report.txt'), 'engine prompt must carry the file name');
  assert.ok(prompt.includes('11 B'), 'engine prompt must carry the real size from disk');
  assert.ok(prompt.endsWith('帮我看看这个文件'), 'user text must stay at the end of the prompt');

  const events = db.listSessionEvents(session.id).filter((e) => e.type === 'user_msg');
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.text, '帮我看看这个文件', 'UI bubble must stay clean');
  assert.ok(!String(events[0].payload.text).includes('本地文件'), 'no internal note in payload.text');

  const persisted = events[0].payload.files as FileAttachment[];
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].name, 'report.txt');
  assert.equal(persisted[0].path, file.path);
  assert.equal(persisted[0].size, 11, 'size must be re-stat-ed from disk');
});

test('file-only message (no text) still runs a turn with the note as the prompt', async () => {
  const { db, orchestrator, session, uploadsDir, turns } = await setup();
  const file = makeFile(uploadsDir, 'only.bin', 'xyz');

  await orchestrator.sendUserMessage(session.id, '', undefined, { files: [file] });

  assert.equal(turns.length, 1);
  assert.ok(turns[0].prompt.includes(file.path));
  const ev = db.listSessionEvents(session.id).filter((e) => e.type === 'user_msg')[0];
  assert.equal(ev.payload.text, '');
  assert.equal((ev.payload.files as FileAttachment[]).length, 1);
});

test('messages without files behave exactly as before (no files key, untouched prompt)', async () => {
  const { db, orchestrator, session, turns } = await setup();

  await orchestrator.sendUserMessage(session.id, 'plain message');

  assert.equal(turns.length, 1);
  assert.equal(turns[0].prompt, 'plain message');
  const ev = db.listSessionEvents(session.id).filter((e) => e.type === 'user_msg')[0];
  assert.equal(ev.payload.text, 'plain message');
  assert.equal('files' in ev.payload, false);
});

test('queued messages keep their files across queue → auto-consume', async () => {
  const { db, orchestrator, session, uploadsDir, turns } = await setup();
  const handle = handleHarnessEvent(orchestrator);
  const file = makeFile(uploadsDir, 'queued.txt', 'queued body');

  const first = await orchestrator.sendUserMessage(session.id, 'turn one');
  assert.equal(first.queued, false);

  const queued = await orchestrator.sendUserMessage(session.id, 'turn two', undefined, {
    files: [file],
  });
  assert.equal(queued.queued, true);
  const queue = orchestrator.getSessionQueue(session.id);
  assert.equal(queue.length, 1);
  assert.equal(queue[0].files?.[0]?.name, 'queued.txt', 'queue item must carry files');

  await handle('claude-code', turnCompleted(session.id, 'one-done'));
  assert.equal(turns.length, 2, 'queued message must have been executed');
  assert.ok(turns[1].prompt.includes(file.path), 'queued turn prompt must include the file note');

  const events = db.listSessionEvents(session.id).filter((e) => e.type === 'user_msg');
  const queuedEvent = events.find((e) => e.payload.text === 'turn two');
  assert.ok(queuedEvent, 'queued message must persist as its own user_msg');
  assert.equal((queuedEvent.payload.files as FileAttachment[]).length, 1);
});

test('interrupt mode carries files straight into the immediate turn', async () => {
  const { db, orchestrator, session, uploadsDir, turns } = await setup();
  const file = makeFile(uploadsDir, 'steer.txt', 'steer body');

  await orchestrator.sendUserMessage(session.id, 'long turn');
  const result = await orchestrator.sendUserMessage(session.id, 'urgent', undefined, {
    mode: 'interrupt',
    files: [file],
  });
  assert.equal(result.queued, false);
  assert.equal(result.interrupted, true);
  assert.equal(turns.length, 2);
  assert.ok(turns[1].prompt.includes(file.path));
  const ev = db
    .listSessionEvents(session.id)
    .filter((e) => e.type === 'user_msg')
    .find((e) => e.payload.text === 'urgent');
  assert.ok(ev);
  assert.equal((ev.payload.files as FileAttachment[]).length, 1);
});

test('missing on-disk files are still surfaced (declared size kept, no crash)', async () => {
  const { db, orchestrator, session, turns } = await setup();
  await orchestrator.sendUserMessage(session.id, 'ghost', undefined, {
    files: [
      {
        id: 'file_ghost',
        name: 'ghost.bin',
        mimeType: 'application/octet-stream',
        size: 2048,
        path: path.join(os.tmpdir(), 'definitely-not-there', 'ghost.bin'),
      },
    ],
  });
  assert.equal(turns.length, 1);
  assert.ok(turns[0].prompt.includes('ghost.bin'));
  assert.ok(turns[0].prompt.includes('2 KB'), 'declared size is kept when stat fails');
  const ev = db.listSessionEvents(session.id).filter((e) => e.type === 'user_msg')[0];
  assert.equal((ev.payload.files as FileAttachment[]).length, 1);
});

test('route order guard: /api/uploads/file/** is registered before the /api/uploads/* wildcard', () => {
  const source = fs.readFileSync(path.join(HERE, '..', 'src', 'index.ts'), 'utf8');
  const postFile = source.indexOf("app.post('/api/uploads/file'");
  const getFile = source.indexOf("app.get('/api/uploads/file/:projectScope/:storedName'");
  const delFile = source.indexOf("app.delete('/api/uploads/file/:projectScope/:storedName'");
  const wildcard = source.indexOf("app.get('/api/uploads/*'");

  assert.ok(postFile > 0 && getFile > 0 && delFile > 0 && wildcard > 0, 'all routes must exist');
  assert.ok(
    postFile < wildcard,
    'POST /api/uploads/file must be registered before the /api/uploads/* wildcard',
  );
  assert.ok(
    getFile < wildcard,
    'GET /api/uploads/file/:scope/:name would be shadowed by the /api/uploads/* wildcard',
  );
  assert.ok(delFile < wildcard, 'DELETE /api/uploads/file/... must also precede the wildcard');

  // The POST endpoint must return the FileAttachment object itself (front-end contract).
  const postBlock = source.slice(postFile, getFile);
  assert.ok(
    postBlock.includes('return c.json(attachment, 201);'),
    'POST /api/uploads/file must return the FileAttachment object directly with 201',
  );
  assert.ok(
    !postBlock.includes('{ ok: true, file: attachment }'),
    'the wrapped { ok, file } shape must be gone',
  );
});
