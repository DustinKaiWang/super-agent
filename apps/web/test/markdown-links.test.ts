import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import {
  findInlineImages,
  isHorizontalRule,
  isLikelyDirectoryPath,
  parseLocalPath,
  resolveChatImageSrc,
  splitTextWithLinks,
  tokenizeInlineCode,
  tokenizeInlineMarkdown,
} from '../src/lib/markdown-links.ts';

function texts(tokens: ReturnType<typeof tokenizeInlineMarkdown>): string {
  return tokens
    .map((t) => {
      if (t.kind === 'link') return `${t.text}|${t.href}`;
      if (t.kind === 'file-link') return `${t.text}|file:${t.path}${t.lineRange ? `#${t.lineRange}` : ''}`;
      if (t.kind === 'bold') return `**${t.text}**`;
      if (t.kind === 'code') return `\`${t.text}\``;
      if (t.kind === 'image') return `![${t.alt}](${t.src})`;
      return t.text;
    })
    .join('');
}

function linkTokens(tokens: ReturnType<typeof tokenizeInlineMarkdown>) {
  return tokens.filter((t) => t.kind === 'link') as Array<{ kind: 'link'; text: string; href: string }>;
}

function fileTokens(tokens: ReturnType<typeof tokenizeInlineMarkdown>) {
  return tokens.filter((t) => t.kind === 'file-link') as Array<{
    kind: 'file-link';
    text: string;
    path: string;
    lineRange?: string;
  }>;
}

describe('splitTextWithLinks', () => {
  it('linkifies bare https:// URLs', () => {
    const tokens = splitTextWithLinks('see https://example.com/docs for details');
    assert.deepEqual(tokens, [
      { kind: 'text', text: 'see ' },
      { kind: 'link', text: 'https://example.com/docs', href: 'https://example.com/docs' },
      { kind: 'text', text: ' for details' },
    ]);
  });

  it('linkifies bare http:// URLs', () => {
    const tokens = splitTextWithLinks('http://localhost:3000/api');
    assert.equal(tokens.length, 1);
    assert.equal(tokens[0].kind, 'link');
    assert.equal(tokens[0].href, 'http://localhost:3000/api');
  });

  it('handles URLs tight against Chinese text', () => {
    const tokens = splitTextWithLinks('访问https://example.com/docs查看详情');
    assert.deepEqual(tokens, [
      { kind: 'text', text: '访问' },
      { kind: 'link', text: 'https://example.com/docs', href: 'https://example.com/docs' },
      { kind: 'text', text: '查看详情' },
    ]);
  });

  it('strips trailing sentence punctuation', () => {
    const tokens = splitTextWithLinks('https://example.com/docs，然后说。');
    const link = linkTokens(tokens)[0];
    assert.equal(link.href, 'https://example.com/docs');
    assert.ok(tokens.some((t) => t.kind === 'text' && t.text.includes('，')));
  });

  it('strips a dangling trailing period', () => {
    const tokens = splitTextWithLinks('at https://example.com/a.');
    assert.deepEqual(tokens, [
      { kind: 'text', text: 'at ' },
      { kind: 'link', text: 'https://example.com/a', href: 'https://example.com/a' },
      { kind: 'text', text: '.' },
    ]);
  });

  it('strips an unbalanced trailing bracket', () => {
    const tokens = splitTextWithLinks('(see https://example.com/a)');
    const link = linkTokens(tokens)[0];
    assert.equal(link.href, 'https://example.com/a');
  });

  it('keeps balanced parentheses in Wikipedia URLs', () => {
    const tokens = splitTextWithLinks('read https://en.wikipedia.org/wiki/Foo_(bar) now');
    const link = linkTokens(tokens)[0];
    assert.equal(link.href, 'https://en.wikipedia.org/wiki/Foo_(bar)');
  });

  it('accepts case-insensitive schemes but keeps the original casing', () => {
    const tokens = splitTextWithLinks('HTTP://Example.COM/A');
    assert.deepEqual(tokens, [{ kind: 'link', text: 'HTTP://Example.COM/A', href: 'HTTP://Example.COM/A' }]);
  });

  it('rejects truncated schemes like "https://" with no body', () => {
    assert.ok(!splitTextWithLinks('broken https:// link').some((t) => t.kind === 'link'));
  });
});

describe('tokenizeInlineMarkdown', () => {
  it('keeps inline code as code tokens without linkifying inner URLs', () => {
    const tokens = tokenizeInlineMarkdown('run `https://example.com` now');
    assert.deepEqual(tokens, [
      { kind: 'text', text: 'run ' },
      { kind: 'code', text: 'https://example.com' },
      { kind: 'text', text: ' now' },
    ]);
    assert.equal(linkTokens(tokens).length, 0);
  });

  it('parses markdown links to link tokens', () => {
    const tokens = tokenizeInlineMarkdown('docs: [Super Agent](https://example.com/guide)');
    assert.deepEqual(tokens, [
      { kind: 'text', text: 'docs: ' },
      { kind: 'link', text: 'Super Agent', href: 'https://example.com/guide' },
    ]);
  });

  it('round-trips plain content through the tokenizer', () => {
    assert.equal(
      texts(tokenizeInlineMarkdown('**bold** and `code` and https://example.com/a')),
      '**bold** and `code` and https://example.com/a|https://example.com/a',
    );
  });

  it('parses bold spans', () => {
    const tokens = tokenizeInlineMarkdown('a **bold** b');
    assert.deepEqual(tokens, [
      { kind: 'text', text: 'a ' },
      { kind: 'bold', text: 'bold' },
      { kind: 'text', text: ' b' },
    ]);
  });

  it('parses inline code nested inside bold', () => {
    assert.deepEqual(tokenizeInlineMarkdown('**`SuperAgent-v0.1.1.exe`**'), [
      {
        kind: 'bold',
        text: '`SuperAgent-v0.1.1.exe`',
        children: [{ kind: 'code', text: 'SuperAgent-v0.1.1.exe' }],
      },
    ]);
  });

  it('parses mixed bold text and inline code recursively', () => {
    assert.deepEqual(tokenizeInlineMarkdown('**前缀 `code` 后缀**'), [
      {
        kind: 'bold',
        text: '前缀 `code` 后缀',
        children: [
          { kind: 'text', text: '前缀 ' },
          { kind: 'code', text: 'code' },
          { kind: 'text', text: ' 后缀' },
        ],
      },
    ]);
  });

  it('keeps markdown-like syntax literal inside inline code', () => {
    assert.deepEqual(tokenizeInlineMarkdown('`**literal**`'), [{ kind: 'code', text: '**literal**' }]);
  });

  it('never turns javascript: markdown links into link tokens', () => {
    const tokens = tokenizeInlineMarkdown('[x](javascript:alert(1))');
    assert.equal(linkTokens(tokens).length, 0);
    assert.ok(tokens.every((t) => t.kind === 'text'));
  });

  it('never turns a remote file: markdown link into a link or file-link token', () => {
    const tokens = tokenizeInlineMarkdown('[f](file://evil.com/share/a.exe)');
    assert.equal(linkTokens(tokens).length, 0);
    assert.equal(fileTokens(tokens).length, 0);
    assert.ok(tokens.every((t) => t.kind === 'text'));
  });

  it('never turns data: markdown links into link tokens', () => {
    const tokens = tokenizeInlineMarkdown('[d](data:text/html,<script>alert(1)</script>)');
    assert.equal(linkTokens(tokens).length, 0);
  });

  it('never linkifies bare non-http schemes in plain text', () => {
    assert.equal(linkTokens(splitTextWithLinks('open file:///C:/a.exe and data:text/html,<b>hi</b>')).length, 0);
    assert.equal(linkTokens(splitTextWithLinks('evil javascript:alert(1)')).length, 0);
  });

  it('emits inline-code URLs as verbatim code tokens (renderer linkifies them)', () => {
    const tokens = tokenizeInlineMarkdown('`https://example.com` and [docs](https://example.com/docs)');
    assert.deepEqual(
      tokens.map((t) => t.kind),
      ['code', 'text', 'link'],
    );
    assert.equal(tokens[1].kind === 'text' && tokens[1].text, ' and ');
    assert.equal(linkTokens(tokens)[0].href, 'https://example.com/docs');
  });
});

describe('isHorizontalRule', () => {
  it('recognizes --- dividers with optional surrounding spaces', () => {
    assert.equal(isHorizontalRule('---'), true);
    assert.equal(isHorizontalRule('  ---  '), true);
    assert.equal(isHorizontalRule('-----'), true);
  });

  it('recognizes *** and ___ dividers', () => {
    assert.equal(isHorizontalRule('***'), true);
    assert.equal(isHorizontalRule('  ***  '), true);
    assert.equal(isHorizontalRule('___'), true);
  });

  it('rejects non-standalone or too-short markers', () => {
    assert.equal(isHorizontalRule('--'), false);
    assert.equal(isHorizontalRule('--- text ---'), false);
    assert.equal(isHorizontalRule('- - -'), false);
    assert.equal(isHorizontalRule('***bold***'), false);
  });
});

describe('local file:// markdown links', () => {
  it('parses a three-slash Windows file URL', () => {
    const tokens = tokenizeInlineMarkdown(
      '[SuperAgent-dev.exe](file:///D:/open_code/super-agent/dist/SuperAgent-dev.exe)',
    );
    const [chip] = fileTokens(tokens);
    assert.ok(chip, 'expected a file-link token');
    assert.equal(chip.text, 'SuperAgent-dev.exe');
    assert.equal(chip.path, 'D:/open_code/super-agent/dist/SuperAgent-dev.exe');
    assert.equal(chip.lineRange, undefined);
    assert.equal(linkTokens(tokens).length, 0);
  });

  it('parses an optional #L10-L20 line range', () => {
    const tokens = tokenizeInlineMarkdown('[b.ts](file:///D:/a/b.ts#L10-L20)');
    const [chip] = fileTokens(tokens);
    assert.equal(chip.path, 'D:/a/b.ts');
    assert.equal(chip.lineRange, 'L10-L20');
  });

  it('keeps the leading slash for POSIX absolute paths', () => {
    const tokens = tokenizeInlineMarkdown('[notes.md](file:///Users/dev/notes.md)');
    const [chip] = fileTokens(tokens);
    assert.equal(chip.path, '/Users/dev/notes.md');
  });

  it('decodes %20 spaces in the path', () => {
    const tokens = tokenizeInlineMarkdown('[read me.md](file:///C:/My%20Docs/read%20me.md)');
    const [chip] = fileTokens(tokens);
    assert.equal(chip.path, 'C:/My Docs/read me.md');
  });

  it('rejects remote/UNC file URLs so SMB paths never reach the OS', () => {
    for (const md of ['[a](file://evil.com/share/a.exe)', '[b](file:////server/share/a.exe)']) {
      const tokens = tokenizeInlineMarkdown(md);
      assert.equal(fileTokens(tokens).length, 0, md);
      assert.equal(linkTokens(tokens).length, 0, md);
    }
  });

  it('rejects NUL bytes, malformed escapes, javascript: and data: targets', () => {
    for (const md of [
      '[nul](file:///D:/a%00b)',
      '[bad](file:///D:/a%2.md)',
      '[x](javascript:alert%281%29)',
      '[d](data:text/html,x)',
    ]) {
      const tokens = tokenizeInlineMarkdown(md);
      assert.equal(fileTokens(tokens).length, 0, md);
      assert.equal(linkTokens(tokens).length, 0, md);
    }
  });
});

describe('splitTextWithLinks for inline-code bodies', () => {
  it('splits a bare URL into a single link token', () => {
    const tokens = splitTextWithLinks('https://example.com/x');
    assert.deepEqual(tokens, [
      { kind: 'link', text: 'https://example.com/x', href: 'https://example.com/x' },
    ]);
  });

  it('splits Chinese prefix text from a trailing URL', () => {
    const tokens = splitTextWithLinks('下载地址：https://example.com/x');
    const [first, second] = tokens;
    assert.equal(first.kind, 'text');
    assert.equal(first.kind === 'text' && first.text, '下载地址：');
    assert.equal(second.kind, 'link');
    assert.equal(second.kind === 'link' && second.href, 'https://example.com/x');
  });
});

function imageTokens(tokens: ReturnType<typeof tokenizeInlineMarkdown>) {
  return tokens.filter((t) => t.kind === 'image') as Array<{
    kind: 'image';
    alt: string;
    src: string;
  }>;
}

describe('tokenizeInlineMarkdown · markdown images', () => {
  it('emits a single image token for a local file:// target', () => {
    const tokens = tokenizeInlineMarkdown('![截图](file:///D:/shots/a.png)');
    assert.deepEqual(tokens, [
      { kind: 'image', alt: '截图', src: 'file:///D:/shots/a.png' },
    ]);
    // Never split into '!' + file-link.
    assert.equal(fileTokens(tokens).length, 0);
    assert.equal(linkTokens(tokens).length, 0);
  });

  it('emits a single image token for a Windows drive path', () => {
    assert.deepEqual(imageTokens(tokenizeInlineMarkdown('![a](D:\\shots\\a.png)')), [
      { kind: 'image', alt: 'a', src: 'D:\\shots\\a.png' },
    ]);
  });

  it('accepts an angle-bracketed target containing spaces', () => {
    assert.deepEqual(imageTokens(tokenizeInlineMarkdown('![a](<my shots/a b.png>)')), [
      { kind: 'image', alt: 'a', src: 'my shots/a b.png' },
    ]);
  });

  it('accepts an optional title and ignores it', () => {
    assert.deepEqual(imageTokens(tokenizeInlineMarkdown('![a](shot.png "标题")')), [
      { kind: 'image', alt: 'a', src: 'shot.png' },
    ]);
  });

  it('keeps surrounding text intact', () => {
    const tokens = tokenizeInlineMarkdown('前文 ![a](shot.png) 后文');
    assert.equal(tokens[0].kind, 'text');
    assert.equal(tokens[0].kind === 'text' && tokens[0].text, '前文 ');
    assert.equal(tokens[1].kind, 'image');
    assert.equal(tokens[2].kind === 'text' && tokens[2].text, ' 后文');
  });

  it('does not tokenize images inside inline code', () => {
    const tokens = tokenizeInlineMarkdown('`![a](shot.png)`');
    assert.equal(imageTokens(tokens).length, 0);
    assert.equal(tokens[0].kind, 'code');
  });

  it('skips an empty target and keeps the raw marker as text', () => {
    const tokens = tokenizeInlineMarkdown('![](   )');
    assert.equal(imageTokens(tokens).length, 0);
  });
});

describe('resolveChatImageSrc', () => {
  it('passes through http(s) URLs', () => {
    assert.equal(
      resolveChatImageSrc('https://example.com/a.png'),
      'https://example.com/a.png',
    );
    assert.equal(
      resolveChatImageSrc('http://example.com/a.webp'),
      'http://example.com/a.webp',
    );
  });

  it('passes same-origin /api/ assets through untouched', () => {
    assert.equal(
      resolveChatImageSrc('/api/uploads/file/p/x.png'),
      '/api/uploads/file/p/x.png',
    );
    assert.equal(
      resolveChatImageSrc('/api/goals/g1/report/asset?path=assets%2Fa.png'),
      '/api/goals/g1/report/asset?path=assets%2Fa.png',
    );
  });

  it('proxies local raster paths through /api/local-image', () => {
    const cases = [
      ['file:///D:/shots/a.PNG', 'file:///D:/shots/a.PNG'],
      ['D:\\shots\\a.jpg', 'D:\\shots\\a.jpg'],
      ['/home/me/a.webp', '/home/me/a.webp'],
      ['reports/assets/a.gif', 'reports/assets/a.gif'],
      ['./shot.bmp?v=2', './shot.bmp?v=2'],
    ] as const;
    for (const [src, expected] of cases) {
      assert.equal(
        resolveChatImageSrc(src),
        `/api/local-image?path=${encodeURIComponent(expected)}`,
        src,
      );
    }
  });

  it('appends the project scope when provided', () => {
    assert.equal(
      resolveChatImageSrc('file:///D:/shots/a.png', 'proj-1'),
      `/api/local-image?path=${encodeURIComponent('file:///D:/shots/a.png')}&projectId=proj-1`,
    );
  });

  it('rejects unsafe or unsupported targets', () => {
    const rejected = [
      '',
      '   ',
      'javascript:alert(1)',
      'data:image/png;base64,AAAA',
      '//evil.example/a.png',
      '\\\\server\\share\\a.png',
      'file://host/share/a.png',
      'blob:https://x/y',
      '/local/a.svg',
      '/local/a.svg?v=1',
      'file:///D:/shots/a.svg',
      '../secrets/a.png',
      'reports/../../secrets/a.png',
      'reports/notes.txt',
      'reports/noext',
      'http://',
    ];
    for (const src of rejected) {
      assert.equal(resolveChatImageSrc(src), null, src);
    }
  });

  it('rejects svg even over http(s)', () => {
    assert.equal(resolveChatImageSrc('https://example.com/a.svg'), null);
  });
});

describe('findInlineImages', () => {
  it('collects every image declaration in order', () => {
    const text = 'x ![a](file:///D:/a.png) y ![b](<my b.jpg>) ![c](shot.webp "t")';
    assert.deepEqual(findInlineImages(text), [
      { alt: 'a', src: 'file:///D:/a.png' },
      { alt: 'b', src: 'my b.jpg' },
      { alt: 'c', src: 'shot.webp' },
    ]);
  });

  it('returns an empty list when there is no image', () => {
    assert.deepEqual(findInlineImages('plain text [a](file:///D:/a.png)'), []);
  });
});

describe('local absolute path detection', () => {
  it('recognizes bare Windows directory and file paths with trailing slashes, Chinese, and line suffixes', () => {
    const dirTokens = splitTextWithLinks(
      '截图目录 C:\\Users\\85189\\AppData\\Local\\Temp\\sa-e2e-screenshots\\。',
    );
    const [dirChip] = fileTokens(dirTokens);
    assert.ok(dirChip);
    assert.equal(dirChip.path, 'C:\\Users\\85189\\AppData\\Local\\Temp\\sa-e2e-screenshots\\');
    assert.equal(dirChip.lineRange, undefined);
    assert.ok(dirTokens.some((t) => t.kind === 'text' && t.text === '。'));

    const cnTokens = splitTextWithLinks('见 C:\\Users\\85189\\文档\\报告.pdf，确认');
    assert.equal(fileTokens(cnTokens)[0]?.path, 'C:\\Users\\85189\\文档\\报告.pdf');

    const lineTokens = splitTextWithLinks('报错位置 D:\\code\\a.ts:42 和 D:\\code\\b.ts:42:10 与 D:/code/c.ts#L10-L20。');
    assert.deepEqual(
      fileTokens(lineTokens).map((f) => ({ path: f.path, lineRange: f.lineRange })),
      [
        { path: 'D:\\code\\a.ts', lineRange: '42' },
        { path: 'D:\\code\\b.ts', lineRange: '42:10' },
        { path: 'D:/code/c.ts', lineRange: 'L10-L20' },
      ],
    );
  });

  it('recognizes bare file:/// links in plain text', () => {
    const tokens = splitTextWithLinks('打开 file:///D:/code/super-agent/README.md#L10-L20 查看');
    const [chip] = fileTokens(tokens);
    assert.ok(chip);
    assert.equal(chip.path, 'D:/code/super-agent/README.md');
    assert.equal(chip.lineRange, 'L10-L20');
  });

  it('recognizes allowed POSIX absolute roots and ignores REST API routes', () => {
    for (const sample of [
      '/Users/dev/notes.md',
      '/home/alice/project',
      '/tmp/sa-shots/',
      '/var/log/app.log:12',
      '/opt/super-agent',
      '/etc/hosts',
      '/mnt/data/report.pdf',
      '/srv/app',
      '/Volumes/Backup/file.zip',
      '/Library/Preferences',
      '/Applications/SuperAgent.app',
      '/root/.bashrc',
      '/private/tmp/a.png',
    ]) {
      const files = fileTokens(splitTextWithLinks(`see ${sample} ok`));
      assert.equal(files.length, 1, sample);
    }

    for (const nonPath of [
      '/api/credentials',
      '/v1/chat/completions',
      '支持 Win/Linux 双端',
      '点击 编辑/保存 按钮',
      'https://example.com/home/user/doc',
    ]) {
      const files = fileTokens(splitTextWithLinks(nonPath));
      assert.equal(files.length, 0, nonPath);
    }
  });

  it('rejects wildcards, illegal chars, and env-var placeholders', () => {
    for (const bad of [
      '%TEMP%\\sa-e2e-verify-*',
      '$HOME/projects/demo',
      'C:\\foo\\*.ts',
      'C:\\foo\\bar?.png',
      'C:\\foo\\<name>\\a.ts',
      'C:\\foo\\a|b.ts',
    ]) {
      assert.equal(fileTokens(splitTextWithLinks(`check ${bad} now`)).length, 0, bad);
      assert.equal(parseLocalPath(bad), null, bad);
    }
  });

  it('strips trailing Chinese and English punctuation while preserving extensions and trailing slashes', () => {
    const cases: Array<[string, string]> = [
      ['(D:\\a\\b.ts)', 'D:\\a\\b.ts'],
      ['见D:/a/b.png、', 'D:/a/b.png'],
      ['位置 D:\\a\\b.ts.', 'D:\\a\\b.ts'],
      ['路径 D:\\a\\dir\\，', 'D:\\a\\dir\\'],
      ['[C:\\a\\b.ts]', 'C:\\a\\b.ts'],
      ['「/Users/dev/a.md」', '/Users/dev/a.md'],
      ['"C:\\foo\\bar.png"', 'C:\\foo\\bar.png'],
    ];
    for (const [input, expected] of cases) {
      const [chip] = fileTokens(splitTextWithLinks(input));
      assert.ok(chip, `expected file-link for ${input}`);
      assert.equal(chip.path, expected, input);
    }
  });

  it('preserves balanced parentheses in paths like Program Files (x86)', () => {
    assert.deepEqual(parseLocalPath('C:\\Program Files (x86)\\Super Agent\\app'), {
      path: 'C:\\Program Files (x86)\\Super Agent\\app',
    });
  });

  it('handles whole-span and command-mixed inline code via tokenizeInlineCode', () => {
    const wholeWithSpaces = tokenizeInlineCode('C:\\Program Files\\Super Agent\\app');
    assert.deepEqual(wholeWithSpaces, [
      {
        kind: 'file-link',
        text: 'C:\\Program Files\\Super Agent\\app',
        path: 'C:\\Program Files\\Super Agent\\app',
      },
    ]);

    const wholeDirTrailing = tokenizeInlineCode('C:\\Users\\85189\\AppData\\Local\\Temp\\sa-e2e-screenshots\\');
    assert.deepEqual(wholeDirTrailing, [
      {
        kind: 'file-link',
        text: 'C:\\Users\\85189\\AppData\\Local\\Temp\\sa-e2e-screenshots\\',
        path: 'C:\\Users\\85189\\AppData\\Local\\Temp\\sa-e2e-screenshots\\',
      },
    ]);

    const wholeWithLine = tokenizeInlineCode('D:\\code\\a.ts:42:10');
    assert.deepEqual(wholeWithLine, [
      {
        kind: 'file-link',
        text: 'D:\\code\\a.ts',
        path: 'D:\\code\\a.ts',
        lineRange: '42:10',
      },
    ]);

    const mixedCmd = tokenizeInlineCode('cd D:\\code\\super-code\\super-agent');
    assert.deepEqual(mixedCmd, [
      { kind: 'text', text: 'cd ' },
      {
        kind: 'file-link',
        text: 'D:\\code\\super-code\\super-agent',
        path: 'D:\\code\\super-code\\super-agent',
      },
    ]);
  });

  it('classifies directory vs file paths heuristically for chip icons', () => {
    assert.equal(isLikelyDirectoryPath('C:\\Users\\85189\\AppData\\Local\\Temp\\sa-e2e-screenshots\\'), true);
    assert.equal(isLikelyDirectoryPath('D:/code/super-code/super-agent'), true);
    assert.equal(isLikelyDirectoryPath('D:\\code\\a.ts'), false);
    assert.equal(isLikelyDirectoryPath('/Users/dev/.env'), false);
    assert.equal(isLikelyDirectoryPath('/Users/dev/Makefile'), false);
  });
});
