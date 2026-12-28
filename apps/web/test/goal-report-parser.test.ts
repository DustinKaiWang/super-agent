import { strict as assert } from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  parseMermaidFlowchart,
  parseReportMarkdownBlocks,
  resolveReportAssetUrl,
} from '../src/components/goal/goal-report-parser.ts';

describe('parseReportMarkdownBlocks', () => {
  it('parses mixed headings, tables, lists, quotes, images, rules, code and mermaid', () => {
    const markdown = [
      '# 阶段总览',
      '',
      '这里汇总**关键进展**与后续计划。',
      '',
      '| 阶段 | 状态 |',
      '| --- | :---: |',
      '| 调研 | 完成 |',
      '| 实现 | 进行中 |',
      '',
      '- 第一项',
      '- 第二项',
      '',
      '> 等待人工确认',
      '> 确认后继续',
      '',
      '![架构图](./assets/arch.png)',
      '',
      '---',
      '',
      '```ts',
      'const answer = 42;',
      '```',
      '',
      '```mermaid',
      'flowchart LR',
      '  P1["调研"] --> P2["实现"]',
      '  class P1 done',
      '  class P2 running',
      '```',
    ].join('\n');

    const blocks = parseReportMarkdownBlocks(markdown);
    assert.deepEqual(
      blocks.map((block) => block.type),
      [
        'heading',
        'paragraph',
        'table',
        'list',
        'blockquote',
        'image',
        'hr',
        'code',
        'mermaid',
      ],
    );

    assert.deepEqual(blocks[0], { type: 'heading', level: 1, text: '阶段总览' });
    assert.deepEqual(blocks[1], {
      type: 'paragraph',
      text: '这里汇总**关键进展**与后续计划。',
    });
    assert.deepEqual(blocks[2], {
      type: 'table',
      table: {
        header: ['阶段', '状态'],
        aligns: ['left', 'center'],
        rows: [
          ['调研', '完成'],
          ['实现', '进行中'],
        ],
      },
    });
    assert.deepEqual(blocks[3], {
      type: 'list',
      ordered: false,
      items: ['第一项', '第二项'],
    });
    assert.deepEqual(blocks[4], {
      type: 'blockquote',
      lines: ['等待人工确认', '确认后继续'],
    });
    assert.deepEqual(blocks[5], {
      type: 'image',
      alt: '架构图',
      src: './assets/arch.png',
    });
    assert.deepEqual(blocks[6], { type: 'hr' });
    assert.deepEqual(blocks[7], {
      type: 'code',
      lang: 'ts',
      code: 'const answer = 42;',
    });
    assert.equal(blocks[8].type, 'mermaid');
    if (blocks[8].type === 'mermaid') {
      assert.deepEqual(blocks[8].diagram, {
        direction: 'LR',
        nodes: [
          { id: 'P1', label: '调研', status: 'done' },
          { id: 'P2', label: '实现', status: 'running' },
        ],
        edges: [{ from: 'P1', to: 'P2' }],
      });
    }
  });

  it('parses ordered lists and preserves nested list text', () => {
    const blocks = parseReportMarkdownBlocks('1. 准备环境\n2. 执行验证\n   - 运行单测');
    assert.deepEqual(blocks, [
      {
        type: 'list',
        ordered: true,
        items: ['准备环境', '执行验证\n- 运行单测'],
      },
    ]);
  });

  it('returns an empty list for blank input', () => {
    assert.deepEqual(parseReportMarkdownBlocks('  \n\n'), []);
  });
});

describe('parseMermaidFlowchart', () => {
  it('parses flowchart LR nodes, labeled edges and class status mapping', () => {
    const flow = parseMermaidFlowchart(`flowchart LR
  P1["需求分析"] --> P2["方案设计"]
  P2 -->|审批通过| P3("实现")
  P3 --> P4[验证]
  class P1 done
  class P2 running
  class P3 waiting_gate
  class P4 pending`);

    assert.deepEqual(flow, {
      direction: 'LR',
      nodes: [
        { id: 'P1', label: '需求分析', status: 'done' },
        { id: 'P2', label: '方案设计', status: 'running' },
        { id: 'P3', label: '实现', status: 'waiting_gate' },
        { id: 'P4', label: '验证', status: 'pending' },
      ],
      edges: [
        { from: 'P1', to: 'P2' },
        { from: 'P2', to: 'P3', label: '审批通过' },
        { from: 'P3', to: 'P4' },
      ],
    });
  });

  it('parses graph TD and remaining status semantics', () => {
    const flow = parseMermaidFlowchart(`graph TD
  A[开始] --> B("跳过")
  B --> C[结束]
  D[普通节点]
  class A skipped
  class B skipped
  class C end
  class D neutral`);

    assert.ok(flow);
    assert.equal(flow.direction, 'TD');
    assert.deepEqual(
      flow.nodes.map((node) => [node.id, node.label, node.status]),
      [
        ['A', '开始', 'skipped'],
        ['B', '跳过', 'skipped'],
        ['C', '结束', 'end'],
        ['D', '普通节点', 'neutral'],
      ],
    );
    assert.deepEqual(flow.edges, [
      { from: 'A', to: 'B' },
      { from: 'B', to: 'C' },
    ]);
  });

  it('supports implicit edge nodes and comma-separated class targets', () => {
    const flow = parseMermaidFlowchart(`flowchart LR
  A --> B
  B --> C
  class A,B done`);

    assert.deepEqual(flow, {
      direction: 'LR',
      nodes: [
        { id: 'A', label: 'A', status: 'done' },
        { id: 'B', label: 'B', status: 'done' },
        { id: 'C', label: 'C', status: 'neutral' },
      ],
      edges: [
        { from: 'A', to: 'B' },
        { from: 'B', to: 'C' },
      ],
    });
  });

  it('degrades to null for unsupported or invalid diagrams', () => {
    assert.equal(parseMermaidFlowchart('sequenceDiagram\nA->>B: hi'), null);
    assert.equal(parseMermaidFlowchart('flowchart LR\nnot valid mermaid'), null);
    assert.equal(parseMermaidFlowchart('flowchart LR\nA["broken'), null);
    assert.equal(parseMermaidFlowchart(''), null);
  });
});

describe('resolveReportAssetUrl', () => {
  it('maps safe relative asset paths to the goal asset endpoint', () => {
    assert.equal(
      resolveReportAssetUrl('goal-1', './assets/foo.png'),
      '/api/goals/goal-1/report/asset?path=assets%2Ffoo.png',
    );
    assert.equal(
      resolveReportAssetUrl('goal/一', 'assets/sub/foo.png'),
      '/api/goals/goal%2F%E4%B8%80/report/asset?path=assets%2Fsub%2Ffoo.png',
    );
  });

  it('allows standard http and https image URLs', () => {
    assert.equal(
      resolveReportAssetUrl('goal-1', 'https://example.com/arch.png'),
      'https://example.com/arch.png',
    );
    assert.equal(
      resolveReportAssetUrl('goal-1', 'http://example.com/arch.png'),
      'http://example.com/arch.png',
    );
  });

  it('blocks path traversal and encoded traversal', () => {
    assert.equal(resolveReportAssetUrl('goal-1', '../assets/foo.png'), null);
    assert.equal(resolveReportAssetUrl('goal-1', 'assets/../secret.png'), null);
    assert.equal(resolveReportAssetUrl('goal-1', './assets/%2e%2e/secret.png'), null);
    assert.equal(resolveReportAssetUrl('goal-1', 'assets/%252e%252e/secret.png'), null);
  });

  it('blocks dangerous protocols and non-asset relative paths', () => {
    assert.equal(resolveReportAssetUrl('goal-1', 'javascript:alert(1)'), null);
    assert.equal(resolveReportAssetUrl('goal-1', 'data:image/png;base64,AAAA'), null);
    assert.equal(resolveReportAssetUrl('goal-1', 'file:///etc/passwd'), null);
    assert.equal(resolveReportAssetUrl('goal-1', '//evil.example/x.png'), null);
    assert.equal(resolveReportAssetUrl('goal-1', './other/foo.png'), null);
  });
});
