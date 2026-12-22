import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { formatToolStepInput } from '../src/lib/tool-input-summary.ts';

describe('formatToolStepInput', () => {
  it('extracts the command field from a JSON payload', () => {
    assert.equal(formatToolStepInput('{"command":"ls -la"}'), 'ls -la');
  });

  it('extracts the cmd alias, including commands with quotes and newlines', () => {
    assert.equal(formatToolStepInput('{"cmd":"git status --short"}'), 'git status --short');
    assert.equal(
      formatToolStepInput('{"cmd":"node -e \\"console.log(1)\\"\\nls"}'),
      'node -e "console.log(1)"\nls',
    );
  });

  it('keeps JSON objects without a command field verbatim', () => {
    const raw = '{"path":"apps/web/src/api.ts","content":"hello"}';
    assert.equal(formatToolStepInput(raw), raw);
  });

  it('keeps plain text and malformed JSON verbatim', () => {
    assert.equal(formatToolStepInput('ls -la'), 'ls -la');
    assert.equal(formatToolStepInput('{not json}'), '{not json}');
    assert.equal(formatToolStepInput(''), '');
  });

  it('falls back when command is not a non-blank string, and ignores arrays', () => {
    const numeric = '{"command":42}';
    assert.equal(formatToolStepInput(numeric), numeric);
    const blank = '{"command":"   ","cmd":"pwd"}';
    assert.equal(formatToolStepInput(blank), 'pwd');
    const array = '["command"]';
    assert.equal(formatToolStepInput(array), array);
  });
});
