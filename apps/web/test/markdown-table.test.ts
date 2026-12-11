import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { parseTableAligns, parseTableBlock, splitTableRow } from '../src/lib/markdown-links.ts';

describe('splitTableRow', () => {
  it('drops an optional leading/trailing pipe frame', () => {
    assert.deepEqual(splitTableRow('| a | b |'), ['a', 'b']);
    assert.deepEqual(splitTableRow('a | b'), ['a', 'b']);
    assert.deepEqual(splitTableRow('  | a | b |  '), ['a', 'b']);
  });

  it('keeps empty cells', () => {
    assert.deepEqual(splitTableRow('| a |  | c |'), ['a', '', 'c']);
  });

  it('does not split a pipe inside an inline code span', () => {
    assert.deepEqual(splitTableRow('| `a | b` | c |'), ['`a | b`', 'c']);
    assert.deepEqual(splitTableRow('x `a | b` y | z'), ['x `a | b` y', 'z']);
  });

  it('unescapes an escaped pipe instead of splitting on it', () => {
    assert.deepEqual(splitTableRow('x \\| y | z'), ['x | y', 'z']);
    assert.deepEqual(splitTableRow('| a \\| b |'), ['a | b']);
  });
});

describe('parseTableAligns', () => {
  it('parses left / center / right / default alignment', () => {
    assert.deepEqual(parseTableAligns('| :--- | :---: | ---: | --- |'), [
      'left',
      'center',
      'right',
      'left',
    ]);
  });

  it('accepts single-dash delimiters', () => {
    assert.deepEqual(parseTableAligns(':- | -:'), ['left', 'right']);
  });

  it('returns null for a malformed delimiter row', () => {
    assert.equal(parseTableAligns('| nope | --- |'), null);
    assert.equal(parseTableAligns('--- text ---'), null);
  });
});

describe('parseTableBlock', () => {
  it('parses a standard table', () => {
    const lines = ['| Name | Age |', '| --- | ---: |', '| Alice | 30 |', '| Bob | 25 |'];
    const parsed = parseTableBlock(lines, 0);
    assert.ok(parsed);
    assert.deepEqual(parsed.table.header, ['Name', 'Age']);
    assert.deepEqual(parsed.table.aligns, ['left', 'right']);
    assert.deepEqual(parsed.table.rows, [
      ['Alice', '30'],
      ['Bob', '25'],
    ]);
    assert.equal(parsed.next, 4);
  });

  it('accepts header/data rows without leading/trailing pipes', () => {
    const parsed = parseTableBlock(['a | b', '--- | ---', '1 | 2'], 0);
    assert.ok(parsed);
    assert.deepEqual(parsed.table.header, ['a', 'b']);
    assert.deepEqual(parsed.table.rows, [['1', '2']]);
  });

  it('normalises short and long data rows to the header width', () => {
    const parsed = parseTableBlock(['| A | B |', '| --- | --- |', '| 1 |', '| x | y | z |'], 0);
    assert.ok(parsed);
    assert.deepEqual(parsed.table.rows, [
      ['1', ''],
      ['x', 'y'],
    ]);
  });

  it('parses a table that follows a paragraph and stops before the next block', () => {
    const lines = ['Intro paragraph', '', '| A | B |', '| --- | --- |', '| 1 | 2 |', '', '- item'];
    const parsed = parseTableBlock(lines, 2);
    assert.ok(parsed);
    assert.deepEqual(parsed.table.header, ['A', 'B']);
    assert.deepEqual(parsed.table.rows, [['1', '2']]);
    assert.equal(parsed.next, 5);
    // The preceding paragraph line is not a table.
    assert.equal(parseTableBlock(lines, 0), null);
  });

  it('returns null while a table is still streaming (header without delimiter)', () => {
    assert.equal(parseTableBlock(['| A | B |'], 0), null);
  });

  it('returns null for an invalid or mismatched delimiter row', () => {
    assert.equal(parseTableBlock(['| A | B |', '| nope | nope |'], 0), null);
    assert.equal(parseTableBlock(['| A | B |', '| --- |'], 0), null);
  });

  it('does not treat setext headings or escaped/code-only pipes as tables', () => {
    assert.equal(parseTableBlock(['Title', '---'], 0), null);
    assert.equal(parseTableBlock(['a \\| b', '---'], 0), null);
    assert.equal(parseTableBlock(['`a | b`', '---'], 0), null);
  });

  it('never throws on empty or odd input', () => {
    assert.equal(parseTableBlock([], 0), null);
    assert.doesNotThrow(() => parseTableBlock(['| a |', '| --- |', '|'], 0));
  });
});
