import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveNodeRuntimeBridge } from '../src/orchestrator.ts';

const BRIDGES = ['browser-mcp-bridge.js', 'skill-mcp-bridge.js'] as const;

test('import.meta.resolve locates both node-runtime MCP bridge scripts', () => {
  const runtimeEntry = fileURLToPath(import.meta.resolve('@super-agent/node-runtime'));
  const runtimeDistDir = path.dirname(runtimeEntry);

  for (const filename of BRIDGES) {
    const expected = path.join(runtimeDistDir, filename);
    assert.ok(fs.existsSync(expected), `ESM-resolved bridge must exist: ${expected}`);
    assert.equal(resolveNodeRuntimeBridge(filename), expected);
  }
});

test('node-runtime is ESM-only so require.resolve cannot resolve the package', () => {
  const requireFromTest = createRequire(import.meta.url);
  assert.throws(
    () => requireFromTest.resolve('@super-agent/node-runtime'),
    (error: unknown) => {
      assert.equal((error as NodeJS.ErrnoException).code, 'ERR_PACKAGE_PATH_NOT_EXPORTED');
      return true;
    },
  );
});
