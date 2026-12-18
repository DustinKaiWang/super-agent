import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import type { FileAttachment, ImageAttachment } from '@super-agent/protocol';
import {
  addComposerDraftFile,
  addComposerDraftImage,
  clearComposerDraft,
  commanderDraftKey,
  emptyComposerDraft,
  migratePendingComposerDraft,
  operatorDraftKey,
  readComposerDraft,
  removeComposerDraftFile,
  removeComposerDraftImage,
  setComposerDraftText,
  settleComposerDraftFile,
  settleComposerDraftImage,
  writeComposerDraft,
  type ComposerDraftMap,
  type ComposerPendingFile,
  type ComposerPendingImage,
} from '../src/lib/composer-drafts.ts';

function pendingImage(localId: string, name = 'clipboard.png'): ComposerPendingImage {
  return {
    localId,
    name,
    previewUrl: `blob:preview-${localId}`,
    uploading: true,
  };
}

function pendingFile(localId: string, name = 'notes.txt'): ComposerPendingFile {
  return {
    localId,
    name,
    size: 42,
    uploading: true,
  };
}

function imageAttachment(id: string): ImageAttachment {
  return {
    id,
    name: `${id}.png`,
    mimeType: 'image/png',
    url: `/api/uploads/${id}.png`,
  };
}

function fileAttachment(id: string): FileAttachment {
  return {
    id,
    name: `${id}.txt`,
    mimeType: 'text/plain',
    size: 42,
    path: `/tmp/${id}.txt`,
    storedName: `${id}.txt`,
    projectScope: 'project-a',
  };
}

describe('composer draft keys', () => {
  it('isolates projects, Commander sessions, global assistant and Operators', () => {
    const projectA = commanderDraftKey('project-a', 'session-1');
    assert.notEqual(projectA, commanderDraftKey('project-b', 'session-1'));
    assert.notEqual(projectA, commanderDraftKey('project-a', 'session-2'));
    assert.notEqual(projectA, commanderDraftKey('__global__', 'session-1'));
    assert.notEqual(commanderDraftKey('__global__'), commanderDraftKey('project-a'));
    assert.notEqual(operatorDraftKey('operator-1'), operatorDraftKey('operator-2'));
    assert.notEqual(operatorDraftKey('session-1'), projectA);
  });
});

describe('composer draft isolation across project/session switches', () => {
  it('keeps project A text and attachments out of project B and restores them on return', () => {
    const keyA = commanderDraftKey('project-a', 'commander-a');
    const keyB = commanderDraftKey('project-b', 'commander-b');
    let drafts: ComposerDraftMap = {};

    drafts = setComposerDraftText(drafts, keyA, 'Fix the parser');
    drafts = addComposerDraftImage(drafts, keyA, pendingImage('img-a'));
    drafts = addComposerDraftFile(drafts, keyA, pendingFile('file-a'));
    drafts = settleComposerDraftImage(drafts, keyA, 'img-a', imageAttachment('img-a'));
    drafts = settleComposerDraftFile(drafts, keyA, 'file-a', fileAttachment('file-a'));

    // Switch to project B: no text or attachments leak from project A.
    assert.deepEqual(readComposerDraft(drafts, keyB), emptyComposerDraft());

    drafts = setComposerDraftText(drafts, keyB, 'Independent B draft');
    drafts = addComposerDraftImage(drafts, keyB, pendingImage('img-b'));

    // Switch back to project A: its complete draft is restored intact.
    const restoredA = readComposerDraft(drafts, keyA);
    assert.equal(restoredA.text, 'Fix the parser');
    assert.equal(restoredA.images.length, 1);
    assert.equal(restoredA.images[0]?.localId, 'img-a');
    assert.equal(restoredA.images[0]?.previewUrl, 'blob:preview-img-a');
    assert.equal(restoredA.images[0]?.attachment?.id, 'img-a');
    assert.equal(restoredA.images[0]?.uploading, false);
    assert.equal(restoredA.files.length, 1);
    assert.equal(restoredA.files[0]?.att?.id, 'file-a');

    // Project B remains independent.
    const restoredB = readComposerDraft(drafts, keyB);
    assert.equal(restoredB.text, 'Independent B draft');
    assert.equal(restoredB.images[0]?.localId, 'img-b');
    assert.equal(restoredB.files.length, 0);
  });

  it('clears only the sent draft key and leaves other project drafts untouched', () => {
    const keyA = commanderDraftKey('project-a', 'commander-a');
    const keyB = commanderDraftKey('project-b', 'commander-b');
    const globalKey = commanderDraftKey('__global__', 'assistant');
    let drafts: ComposerDraftMap = {};
    drafts = setComposerDraftText(drafts, keyA, 'Send me');
    drafts = addComposerDraftImage(drafts, keyA, pendingImage('img-a'));
    drafts = setComposerDraftText(drafts, keyB, 'Keep me');
    drafts = addComposerDraftFile(drafts, keyB, pendingFile('file-b'));
    drafts = setComposerDraftText(drafts, globalKey, 'Global draft');

    drafts = clearComposerDraft(drafts, keyA);

    assert.equal(keyA in drafts, false);
    assert.deepEqual(readComposerDraft(drafts, keyA), emptyComposerDraft());
    assert.equal(readComposerDraft(drafts, keyB).text, 'Keep me');
    assert.equal(readComposerDraft(drafts, keyB).files[0]?.localId, 'file-b');
    assert.equal(readComposerDraft(drafts, globalKey).text, 'Global draft');
  });

  it('routes async attachment results back to their origin draft key', () => {
    const originDraftKey = commanderDraftKey('project-a', 'commander-a');
    const otherDraftKey = commanderDraftKey('project-b', 'commander-b');
    let drafts: ComposerDraftMap = {};
    drafts = addComposerDraftImage(drafts, originDraftKey, pendingImage('img-a'));
    drafts = addComposerDraftFile(drafts, originDraftKey, pendingFile('file-a'));
    drafts = setComposerDraftText(drafts, otherDraftKey, 'Project B note');

    // The user switches to project B while project A's uploads are in flight.
    assert.equal(readComposerDraft(drafts, otherDraftKey).images.length, 0);
    assert.equal(readComposerDraft(drafts, otherDraftKey).files.length, 0);

    // Upload completions are applied against the captured origin key, never B.
    drafts = settleComposerDraftImage(
      drafts,
      originDraftKey,
      'img-a',
      imageAttachment('img-a'),
    );
    drafts = settleComposerDraftFile(drafts, originDraftKey, 'file-a', fileAttachment('file-a'));

    assert.equal(readComposerDraft(drafts, otherDraftKey).images.length, 0);
    assert.equal(readComposerDraft(drafts, otherDraftKey).files.length, 0);
    assert.equal(readComposerDraft(drafts, originDraftKey).images[0]?.attachment?.id, 'img-a');
    assert.equal(readComposerDraft(drafts, originDraftKey).files[0]?.att?.id, 'file-a');

    // A failed upload removes only the origin item, not the other draft.
    drafts = removeComposerDraftImage(drafts, originDraftKey, 'img-a').drafts;
    const failedFile = removeComposerDraftFile(drafts, originDraftKey, 'file-a');
    drafts = failedFile.drafts;
    assert.equal(failedFile.removed?.localId, 'file-a');
    assert.equal(readComposerDraft(drafts, otherDraftKey).text, 'Project B note');
    assert.equal(readComposerDraft(drafts, originDraftKey).images.length, 0);
    assert.equal(readComposerDraft(drafts, originDraftKey).files.length, 0);
  });

  it('deletes empty draft keys to avoid retaining stale entries', () => {
    const key = commanderDraftKey('project-a', 'commander-a');
    let drafts = setComposerDraftText({}, key, '');
    assert.equal(key in drafts, false);

    drafts = addComposerDraftImage(drafts, key, pendingImage('img-a'));
    drafts = setComposerDraftText(drafts, key, 'text');
    drafts = removeComposerDraftImage(drafts, key, 'img-a').drafts;
    assert.equal(key in drafts, true);

    drafts = setComposerDraftText(drafts, key, '');
    assert.equal(key in drafts, false);
  });

  it('preserves leading whitespace while typing instead of treating it as empty', () => {
    const key = commanderDraftKey('project-a', 'commander-a');
    let drafts = setComposerDraftText({}, key, ' ');
    drafts = setComposerDraftText(drafts, key, ' hello');
    assert.equal(readComposerDraft(drafts, key).text, ' hello');
  });

  it('promotes a pending project draft to the loaded Commander session key', () => {
    const pendingKey = commanderDraftKey('project-a');
    const sessionKey = commanderDraftKey('project-a', 'commander-a');
    let drafts: ComposerDraftMap = {};
    drafts = setComposerDraftText(drafts, sessionKey, 'older session draft');
    drafts = addComposerDraftFile(drafts, sessionKey, pendingFile('file-old'));
    drafts = setComposerDraftText(drafts, pendingKey, 'quick entry draft');
    drafts = addComposerDraftImage(drafts, pendingKey, pendingImage('img-a'));

    drafts = migratePendingComposerDraft(drafts, pendingKey, sessionKey);

    assert.equal(pendingKey in drafts, false);
    assert.equal(readComposerDraft(drafts, sessionKey).text, 'quick entry draft');
    assert.equal(readComposerDraft(drafts, sessionKey).images[0]?.localId, 'img-a');
    assert.deepEqual(
      readComposerDraft(drafts, sessionKey).files.map((f) => f.localId),
      ['file-old'],
    );
  });

  it('restores a failed send snapshot only into its own draft key', () => {
    const keyA = commanderDraftKey('project-a', 'commander-a');
    const keyB = commanderDraftKey('project-b', 'commander-b');
    let drafts = setComposerDraftText({}, keyB, 'B still here');
    const snapshot = readComposerDraft({ [keyA]: { text: 'A retry', images: [], files: [] } }, keyA);

    drafts = clearComposerDraft(drafts, keyA);
    drafts = writeComposerDraft(drafts, keyA, snapshot);

    assert.equal(readComposerDraft(drafts, keyA).text, 'A retry');
    assert.equal(readComposerDraft(drafts, keyB).text, 'B still here');
  });
});
