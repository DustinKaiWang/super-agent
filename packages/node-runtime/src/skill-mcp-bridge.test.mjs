import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_PATH = path.join(__dirname, '..', 'dist', 'skill-mcp-bridge.js');

const PROJECT_ID = 'proj-bridge-test';
const ROLE = 'operator';

/** Temp bundled-skills root holding the skill dirs the bridge probes on disk. */
const SKILLS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-skill-bridge-'));
fs.mkdirSync(path.join(SKILLS_DIR, 'code-review', 'scripts'), { recursive: true });
fs.writeFileSync(path.join(SKILLS_DIR, 'code-review', 'SKILL.md'), '---\nname: code-review\n---\nbody\n');
fs.writeFileSync(path.join(SKILLS_DIR, 'code-review', 'scripts', 'lint.mjs'), '// read-only\n');
fs.mkdirSync(path.join(SKILLS_DIR, 'no-scripts'), { recursive: true });
fs.writeFileSync(path.join(SKILLS_DIR, 'no-scripts', 'checklist.md'), '- item\n');

/** Captured requests served by the mock control plane. */
const hits = [];

/**
 * Mock control plane:
 *   GET  /api/internal/skills/index  -> { skills: [...] }
 *   POST /api/internal/skills/read   -> echoes an MCP tool result
 *   POST body name "boom"            -> HTTP 500
 */
function startMockServer() {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      hits.push({ method: req.method, url: req.url, body });

      if (req.url.startsWith('/api/internal/skills/index')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            skillsDir: SKILLS_DIR,
            skills: [
              { id: 'code-review', name: 'Code Review', files: ['scripts/lint.mjs'] },
              { id: 'no-scripts', name: 'No Scripts', files: ['checklist.md'] },
            ],
          }),
        );
        return;
      }
      if (req.url.startsWith('/api/internal/skills/read')) {
        let parsed = {};
        try {
          parsed = JSON.parse(body);
        } catch {
          /* ignore */
        }
        if (parsed.name === 'boom') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'kaboom' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            content: [
              {
                type: 'text',
                text: `SKILL for ${parsed.name}${parsed.file ? `/${parsed.file}` : ''}`,
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });
  return server;
}

function startBridge(apiUrl) {
  const child = spawn(process.execPath, [BRIDGE_PATH], {
    env: {
      ...process.env,
      SUPER_AGENT_API_URL: apiUrl,
      SUPER_AGENT_PROJECT_ID: PROJECT_ID,
      SUPER_AGENT_SKILL_ROLE: ROLE,
      SUPER_AGENT_BUNDLED_SKILLS_DIR: SKILLS_DIR,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (d) => process.stderr.write(`[bridge-stderr] ${d}`));

  const pending = new Map();
  let nextId = 0;
  let lineBuf = '';

  child.stdout.on('data', (chunk) => {
    lineBuf += chunk.toString('utf8');
    let idx;
    while ((idx = lineBuf.indexOf('\n')) >= 0) {
      const line = lineBuf.slice(0, idx);
      lineBuf = lineBuf.slice(idx + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      const resolver = pending.get(msg.id);
      if (resolver) {
        pending.delete(msg.id);
        resolver(msg);
      }
    }
  });

  const request = (method, params = {}) => {
    const id = nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve) => {
      pending.set(id, resolve);
      child.stdin.write(`${payload}\n`);
    });
  };

  return { child, request };
}

describe('skill-mcp-bridge', () => {
  let server;
  let serverAddr;
  let bridge;

  it('boots the mock control plane and bridge subprocess', async () => {
    server = startMockServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    serverAddr = `http://127.0.0.1:${server.address().port}`;
    bridge = startBridge(serverAddr);
    assert.ok(bridge.child.pid > 0);
  });

  it('initialize reports serverInfo name "super-agent-skills"', async () => {
    const res = await bridge.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '0.0.0' },
    });
    assert.equal(res.error, undefined);
    assert.equal(res.result.serverInfo.name, 'super-agent-skills');
    assert.deepEqual(res.result.capabilities, { tools: {} });
  });

  it('tools/list statically exposes read_skill and list_skills', async () => {
    const res = await bridge.request('tools/list', {});
    const names = res.result.tools.map((t) => t.name);
    assert.deepEqual(names.sort(), ['list_skills', 'read_skill']);
    const read = res.result.tools.find((t) => t.name === 'read_skill');
    assert.equal(read.annotations.readOnlyHint, true);
    assert.equal(read.inputSchema.required[0], 'name');
  });

  it('tools/call list_skills forwards projectId and role in the query', async () => {
    const res = await bridge.request('tools/call', { name: 'list_skills', arguments: {} });
    assert.equal(res.error, undefined);
    assert.equal(res.result.isError, undefined);
    assert.match(res.result.content[0].text, /code-review/);

    const hit = hits.at(-1);
    assert.equal(hit.method, 'GET');
    const parsed = new URL(hit.url, 'http://x');
    assert.equal(parsed.pathname, '/api/internal/skills/index');
    assert.equal(parsed.searchParams.get('projectId'), PROJECT_ID);
    assert.equal(parsed.searchParams.get('role'), ROLE);
  });

  it('tools/call read_skill POSTs the full body and returns the content', async () => {
    const res = await bridge.request('tools/call', {
      name: 'read_skill',
      arguments: { name: 'code-review', file: 'checklist.md' },
    });
    assert.equal(res.error, undefined);
    assert.equal(res.result.isError, undefined);
    assert.equal(res.result.content[0].text, 'SKILL for code-review/checklist.md');

    // read_skill may follow the POST with a GET /skills/index (to rebuild the
    // skill's scripts/ path), so pick the read hit instead of the last one.
    const hit = hits.filter((h) => h.url === '/api/internal/skills/read').at(-1);
    assert.ok(hit, 'expected a POST to /api/internal/skills/read');
    assert.equal(hit.method, 'POST');
    const body = JSON.parse(hit.body);
    assert.deepEqual(body, {
      projectId: PROJECT_ID,
      role: ROLE,
      name: 'code-review',
      file: 'checklist.md',
    });
  });

  it('read_skill appends the absolute scriptsDir when the skill ships scripts/', async () => {
    const res = await bridge.request('tools/call', {
      name: 'read_skill',
      arguments: { name: 'code-review' },
    });
    assert.equal(res.error, undefined);
    assert.equal(res.result.isError, undefined);
    // The original skill text stays first; the scripts hint is appended.
    assert.equal(res.result.content[0].text, 'SKILL for code-review');
    const hint = res.result.content.at(-1).text;
    assert.match(hint, /scriptsDir/);
    assert.ok(
      hint.includes(path.join(SKILLS_DIR, 'code-review', 'scripts')),
      `expected absolute scriptsDir in ${hint}`,
    );
  });

  it('read_skill omits the scripts hint when the skill has no scripts/ directory', async () => {
    const res = await bridge.request('tools/call', {
      name: 'read_skill',
      arguments: { name: 'no-scripts' },
    });
    assert.equal(res.result.isError, undefined);
    assert.equal(res.result.content.length, 1);
    assert.equal(res.result.content[0].text, 'SKILL for no-scripts');
  });

  it('read_skill does not invent a scriptsDir for a skill missing from the index', async () => {
    const res = await bridge.request('tools/call', {
      name: 'read_skill',
      arguments: { name: 'unknown-skill' },
    });
    assert.equal(res.result.isError, undefined);
    assert.equal(res.result.content.length, 1);
  });

  it('returns isError:true on HTTP 500 without crashing the bridge', async () => {
    const res = await bridge.request('tools/call', {
      name: 'read_skill',
      arguments: { name: 'boom' },
    });
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /500/);

    // The subprocess must still be responsive after the failure.
    const ping = await bridge.request('ping', {});
    assert.equal(ping.error, undefined);
    assert.ok(bridge.child.exitCode === null, 'bridge should still be running');
  });

  after(async () => {
    if (bridge?.child) {
      bridge.child.stdin.end();
      bridge.child.kill();
    }
    if (server) server.close();
    fs.rmSync(SKILLS_DIR, { recursive: true, force: true });
  });
});
