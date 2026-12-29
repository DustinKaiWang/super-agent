import { strict as assert } from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildGoalArtifactUrl,
  buildGoalReportAssetUrl,
  extractMarkdownImageEntries,
  isSafeGoalArtifactUrl,
  normalizeGoalArtifactPath,
  rewriteGoalMarkdownImages,
} from '../src/lib/goal-artifact-url.ts';
import { resolveReportAssetUrl } from '../src/components/goal/goal-report-parser.ts';

describe('normalizeGoalArtifactPath', () => {
  it('normalizes local paths, backslashes and file URIs', () => {
    assert.equal(normalizeGoalArtifactPath('  references/a.png  '), 'references/a.png');
    assert.equal(normalizeGoalArtifactPath('reports\\assets\\sub\\a.png'), 'reports/assets/sub/a.png');
    assert.equal(normalizeGoalArtifactPath('file:///C:/Users/Me/shot%201.png'), 'C:/Users/Me/shot 1.png');
    assert.equal(normalizeGoalArtifactPath('file:///home/u/shot.png'), '/home/u/shot.png');
    assert.equal(normalizeGoalArtifactPath('file://localhost/tmp/a.png'), '/tmp/a.png');
  });

  it('rejects remote file hosts, control chars and dangerous schemes', () => {
    assert.equal(normalizeGoalArtifactPath('file://evil.example/share/a.png'), '');
    assert.equal(normalizeGoalArtifactPath('file:///tmp/a\u0000.png'), '');
    assert.equal(normalizeGoalArtifactPath('javascript:alert(1)'), '');
    assert.equal(normalizeGoalArtifactPath('vbscript:msgbox(1)'), '');
    assert.equal(normalizeGoalArtifactPath('data:text/html,<script>alert(1)</script>'), '');
    assert.equal(normalizeGoalArtifactPath('C:\\Users\\Me\\a.png'), 'C:/Users/Me/a.png');
  });
});

describe('isSafeGoalArtifactUrl', () => {
  it('accepts same-origin API URLs including Windows/backslash query paths', () => {
    const artifact = buildGoalArtifactUrl('goal-1', 'references/a.png');
    assert.equal(isSafeGoalArtifactUrl(artifact), true);
    assert.equal(isSafeGoalArtifactUrl(artifact, 'goal-1'), true);
    assert.equal(isSafeGoalArtifactUrl(artifact, 'goal-2'), false);
    assert.equal(isSafeGoalArtifactUrl('/api/goals/g/report/asset?path=assets%2Fsub%2Fshot.png'), true);
    assert.equal(isSafeGoalArtifactUrl('/api/goals/g/artifact?path=C%3A%5CUsers%5Ca.png'), true);
    assert.equal(isSafeGoalArtifactUrl('/api/local-image?path=C%3A%2Ftmp%2Fa.png'), true);
    assert.equal(isSafeGoalArtifactUrl('https://example.com/a.png'), true);
    assert.equal(isSafeGoalArtifactUrl('data:image/png;base64,AAAA'), true);
  });

  it('rejects traversal, dangerous schemes and non-image data URIs', () => {
    assert.equal(isSafeGoalArtifactUrl('/api/goals/g/artifact?path=..%2Fsecret.png'), false);
    assert.equal(isSafeGoalArtifactUrl('/api/goals/g/artifact?path=C%3A%5C..%5Csecret.png'), false);
    assert.equal(isSafeGoalArtifactUrl('/api/goals/g/artifact?path=%252e%252e%2Fsecret.png'), false);
    assert.equal(isSafeGoalArtifactUrl('/api/local-image?path=../../etc/passwd'), false);
    assert.equal(isSafeGoalArtifactUrl('/api/goals/g/report'), false);
    assert.equal(isSafeGoalArtifactUrl('//evil.example/a.png'), false);
    assert.equal(isSafeGoalArtifactUrl('javascript:alert(1)'), false);
    assert.equal(isSafeGoalArtifactUrl('data:image/svg+xml;base64,PHN2Zz4='), false);
    assert.equal(isSafeGoalArtifactUrl('data:text/html,<b>x</b>'), false);
    assert.equal(isSafeGoalArtifactUrl('http://'), false);
  });
});

describe('buildGoalArtifactUrl / buildGoalReportAssetUrl', () => {
  it('builds artifact URLs for every local path form', () => {
    const enc = (p: string) => `/api/goals/goal%2F1/artifact?path=${encodeURIComponent(p)}`;
    assert.equal(buildGoalArtifactUrl('goal/1', 'references/a.png'), enc('references/a.png'));
    assert.equal(buildGoalArtifactUrl('goal/1', 'reports/assets/sub/x.png'), enc('reports/assets/sub/x.png'));
    assert.equal(buildGoalArtifactUrl('goal/1', 'assets/x.png'), enc('assets/x.png'));
    assert.equal(buildGoalArtifactUrl('goal/1', 'file:///C:/Users/a b.png'), enc('C:/Users/a b.png'));
    assert.equal(buildGoalArtifactUrl('goal/1', 'C:\\tmp\\shot.png'), enc('C:/tmp/shot.png'));
    assert.equal(buildGoalArtifactUrl('goal/1', '/home/u/shot.png'), enc('/home/u/shot.png'));
    assert.equal(buildGoalArtifactUrl('goal/1', 'javascript:alert(1)'), '');
    assert.equal(buildGoalArtifactUrl('goal/1', 'file://host/share/x.png'), '');
    assert.equal(buildGoalArtifactUrl('goal/1', 'references/../secret.png'), '');
    assert.equal(buildGoalArtifactUrl('goal/1', 'https://example.com/a.png'), 'https://example.com/a.png');
    assert.equal(buildGoalArtifactUrl('goal/1', 'data:image/png;base64,AAAA'), 'data:image/png;base64,AAAA');
    assert.equal(buildGoalArtifactUrl('goal/1', 'data:image/svg+xml;base64,AAAA'), '');
  });

  it('routes report assets (nested and reports/assets) and falls back for local paths', () => {
    const report = (p: string) =>
      `/api/goals/g1/report/asset?path=${encodeURIComponent(p)}`;
    assert.equal(buildGoalReportAssetUrl('g1', 'assets/sub/shot.png'), report('assets/sub/shot.png'));
    assert.equal(buildGoalReportAssetUrl('g1', './assets/shot.png'), report('assets/shot.png'));
    assert.equal(buildGoalReportAssetUrl('g1', 'reports/assets/sub/shot.png'), report('assets/sub/shot.png'));
    assert.equal(buildGoalReportAssetUrl('g1', 'assets\\sub\\shot.png'), report('assets/sub/shot.png'));
    assert.equal(
      buildGoalReportAssetUrl('g1', 'references/ref.png'),
      `/api/goals/g1/artifact?path=${encodeURIComponent('references/ref.png')}`,
    );
    assert.equal(
      buildGoalReportAssetUrl('g1', 'docs/flow.png'),
      `/api/goals/g1/artifact?path=${encodeURIComponent('docs/flow.png')}`,
    );
    assert.equal(
      buildGoalReportAssetUrl('g1', 'file:///C:/tmp/a.png'),
      `/api/goals/g1/artifact?path=${encodeURIComponent('C:/tmp/a.png')}`,
    );
    assert.equal(
      buildGoalReportAssetUrl('g1', '/home/u/a.png'),
      `/api/goals/g1/artifact?path=${encodeURIComponent('/home/u/a.png')}`,
    );
    assert.equal(buildGoalReportAssetUrl('g1', '../assets/a.png'), '');
    assert.equal(buildGoalReportAssetUrl('g1', 'javascript:alert(1)'), '');
    assert.equal(buildGoalReportAssetUrl('g1', 'https://example.com/a.png'), 'https://example.com/a.png');
  });
});

describe('rewriteGoalMarkdownImages / extractMarkdownImageEntries', () => {
  const markdown = [
    '# Report',
    '![arch](assets/sub/arch.png "Arch")',
    '![ref](references/ref.png)',
    '![win](C:\\work\\shot.png)',
    '![ext](https://example.com/a.png)',
    '`![code](assets/inline.png)`',
    '```md',
    '![fenced](assets/fenced.png)',
    '```',
  ].join('\n');

  it('rewrites markdown images by mode and skips fences/inline code/external', () => {
    const plan = rewriteGoalMarkdownImages(markdown, 'g1');
    assert.match(plan, /!\[arch\]\(\/api\/goals\/g1\/artifact\?path=assets%2Fsub%2Farch\.png "Arch"\)/);
    assert.match(plan, /!\[ref\]\(\/api\/goals\/g1\/artifact\?path=references%2Fref\.png\)/);
    assert.match(plan, /!\[win\]\(\/api\/goals\/g1\/artifact\?path=C%3A%2Fwork%2Fshot\.png\)/);
    assert.ok(plan.includes('![ext](https://example.com/a.png)'));
    assert.ok(plan.includes('`![code](assets/inline.png)`'));
    assert.ok(plan.includes('![fenced](assets/fenced.png)'));

    const reportMd = rewriteGoalMarkdownImages(markdown, 'g1', 'report');
    assert.match(reportMd, /!\[arch\]\(\/api\/goals\/g1\/report\/asset\?path=assets%2Fsub%2Farch\.png "Arch"\)/);
    assert.match(reportMd, /!\[ref\]\(\/api\/goals\/g1\/artifact\?path=references%2Fref\.png\)/);
    assert.ok(reportMd.includes('![fenced](assets/fenced.png)'));
  });

  it('extracts all non-fenced images in order with resolved URLs', () => {
    const entries = extractMarkdownImageEntries(markdown, 'g1', 'report');
    assert.deepEqual(
      entries.map((entry) => [entry.alt, entry.rawSrc]),
      [
        ['arch', 'assets/sub/arch.png'],
        ['ref', 'references/ref.png'],
        ['win', 'C:\\work\\shot.png'],
        ['ext', 'https://example.com/a.png'],
      ],
    );
    assert.equal(entries[0].src, '/api/goals/g1/report/asset?path=assets%2Fsub%2Farch.png');
    assert.equal(entries[1].src, '/api/goals/g1/artifact?path=references%2Fref.png');
    assert.equal(entries[2].src, '/api/goals/g1/artifact?path=C%3A%2Fwork%2Fshot.png');
    assert.equal(entries[3].src, 'https://example.com/a.png');
  });
});

describe('resolveReportAssetUrl (compatibility)', () => {
  it('resolves nested, reports/assets, file and absolute image paths', () => {
    assert.equal(resolveReportAssetUrl('g1', 'reports/assets/sub/a.png'), '/api/goals/g1/report/asset?path=assets%2Fsub%2Fa.png');
    assert.equal(resolveReportAssetUrl('g1', 'file:///C:/tmp/a.png'), '/api/goals/g1/artifact?path=C%3A%2Ftmp%2Fa.png');
    assert.equal(resolveReportAssetUrl('g1', 'C:\\tmp\\a.png'), '/api/goals/g1/artifact?path=C%3A%2Ftmp%2Fa.png');
  });

  it('keeps legacy blocks for traversal, protocols and file non-images', () => {
    assert.equal(resolveReportAssetUrl('g1', 'file:///etc/passwd'), null);
    assert.equal(resolveReportAssetUrl('g1', '../assets/a.png'), null);
    assert.equal(resolveReportAssetUrl('g1', 'assets/%2e%2e/a.png'), null);
    assert.equal(resolveReportAssetUrl('g1', 'javascript:alert(1)'), null);
    assert.equal(resolveReportAssetUrl('g1', 'data:image/png;base64,AAAA'), null);
    assert.equal(resolveReportAssetUrl('g1', './other/a.png'), null);
    assert.equal(resolveReportAssetUrl('g1', 'https://example.com/a.png'), 'https://example.com/a.png');
  });
});
