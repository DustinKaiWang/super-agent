import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { resolvePreviewImageSrc, stepImageIndex } from '../src/lib/image-preview.ts';

describe('resolvePreviewImageSrc', () => {
  it('prefers previewUrl, then dataUrl, then url, then attachment.url', () => {
    assert.equal(
      resolvePreviewImageSrc({ previewUrl: 'blob:preview', dataUrl: 'data:image/png;base64,x' }),
      'blob:preview',
    );
    assert.equal(
      resolvePreviewImageSrc({ dataUrl: 'data:image/png;base64,x', url: '/api/uploads/a.png' }),
      'data:image/png;base64,x',
    );
    assert.equal(
      resolvePreviewImageSrc({ url: '/api/uploads/a.png', attachment: { url: '/api/uploads/fallback.png' } }),
      '/api/uploads/a.png',
    );
    assert.equal(resolvePreviewImageSrc({ attachment: { url: '/api/uploads/fallback.png' } }), '/api/uploads/fallback.png');
    assert.equal(resolvePreviewImageSrc({}), '');
  });
});

describe('stepImageIndex', () => {
  it('wraps left/right navigation across the gallery', () => {
    assert.equal(stepImageIndex(0, -1, 3), 2);
    assert.equal(stepImageIndex(2, 1, 3), 0);
    assert.equal(stepImageIndex(1, 1, 1), 0);
    assert.equal(stepImageIndex(0, 1, 0), 0);
  });
});