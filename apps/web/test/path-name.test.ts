import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { extractFolderName } from '../src/lib/path-name.ts';

describe('extractFolderName', () => {
  it('extracts the last segment of Windows paths', () => {
    assert.equal(extractFolderName('C:\\projects\\my-app'), 'my-app');
    assert.equal(extractFolderName('D:\\work\\team\\repo'), 'repo');
  });

  it('extracts the last segment of POSIX paths', () => {
    assert.equal(extractFolderName('/home/me/projects/my-app'), 'my-app');
    assert.equal(extractFolderName('/srv'), 'srv');
  });

  it('ignores trailing and repeated separators', () => {
    assert.equal(extractFolderName('C:\\projects\\my-app\\'), 'my-app');
    assert.equal(extractFolderName('/home/me/my-app/'), 'my-app');
    assert.equal(extractFolderName('/home/me//my-app///'), 'my-app');
    assert.equal(extractFolderName('  /home/me/my-app/  '), 'my-app');
  });

  it('keeps spaces and non-ASCII folder names intact', () => {
    assert.equal(extractFolderName('C:\\Users\\me\\My Projects\\my app'), 'my app');
    assert.equal(extractFolderName('/home/me/项目/超级助手'), '超级助手');
    assert.equal(extractFolderName('C:\\工作\\AI 助手\\'), 'AI 助手');
  });

  it('handles mixed separators and dot segments', () => {
    assert.equal(extractFolderName('C:\\projects/my-app'), 'my-app');
    assert.equal(extractFolderName('/home/me/./my-app'), 'my-app');
  });

  it('returns an empty string for empty input or bare roots', () => {
    assert.equal(extractFolderName(''), '');
    assert.equal(extractFolderName('   '), '');
    assert.equal(extractFolderName('/'), '');
    assert.equal(extractFolderName('\\'), '');
    assert.equal(extractFolderName('C:\\'), '');
    assert.equal(extractFolderName('C:/'), '');
  });
});
