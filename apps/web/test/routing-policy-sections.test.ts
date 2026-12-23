import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import {
  getMissingPolicySlots,
  matchSlotId,
  parseRoutingPolicyOrdered,
  parseRoutingPolicySections,
  serializeRoutingPolicyOrdered,
  serializeRoutingPolicySections,
  ROUTING_POLICY_SLOTS,
  ROUTING_POLICY_SECTION_DEFS,
} from '../src/lib/routing-policy-sections.ts';

describe('routing-policy-sections', () => {
  it('parses standard five sections and round-trips cleanly', () => {
    const markdown = [
      '## 一、调度原则与思路',
      '按风险定档选择模型。',
      '',
      '## 二、Harness 与模型实测调度',
      'Claude Code 工具调用稳定。',
      '',
      '## 三、节点分工与环境边界',
      '无 GUI 节点只跑研发与 CI。',
      '',
      '## 四、成本与预算策略',
      '简单任务一律走轻量模型，强模型只用于发布前校验。',
      '',
      '## 五、踩坑避雷与补充经验',
      '不要用某引擎跑长上下文。',
    ].join('\n');

    const parsed = parseRoutingPolicySections(markdown);
    assert.deepEqual(parsed, {
      principles: '按风险定档选择模型。',
      benchmarks: 'Claude Code 工具调用稳定。',
      nodes: '无 GUI 节点只跑研发与 CI。',
      cost: '简单任务一律走轻量模型，强模型只用于发布前校验。',
      pitfalls: '不要用某引擎跑长上下文。',
      extra: '',
    });

    const serialized = serializeRoutingPolicySections(parsed);
    assert.equal(serialized, markdown);
    // Idempotent: parse → serialize → parse → serialize stays identical.
    assert.equal(serializeRoutingPolicySections(parseRoutingPolicySections(serialized)), serialized);
  });

  it('declares five ordered standard slots', () => {
    assert.deepEqual(
      ROUTING_POLICY_SECTION_DEFS.map((d) => d.key),
      ['principles', 'benchmarks', 'nodes', 'cost', 'pitfalls'],
    );
    assert.equal(ROUTING_POLICY_SECTION_DEFS[0].heading, '## 一、调度原则与思路');
    assert.equal(ROUTING_POLICY_SECTION_DEFS[3].heading, '## 四、成本与预算策略');
    assert.equal(ROUTING_POLICY_SECTION_DEFS[4].heading, '## 五、踩坑避雷与补充经验');
  });

  it('only emits non-empty sections and normalizes extra blank lines', () => {
    const serialized = serializeRoutingPolicySections({
      principles: '  原则一\n\n\n原则二  ',
      benchmarks: '',
      nodes: '节点说明',
      cost: '   ',
      pitfalls: '   ',
      extra: '',
    });
    assert.equal(
      serialized,
      [
        ROUTING_POLICY_SECTION_DEFS[0].heading,
        '原则一',
        '',
        '原则二',
        '',
        ROUTING_POLICY_SECTION_DEFS[2].heading,
        '节点说明',
      ].join('\n'),
    );
    const parsed = parseRoutingPolicySections(serialized);
    assert.equal(parsed.principles, '原则一\n\n原则二');
    assert.equal(parsed.benchmarks, '');
    assert.equal(parsed.cost, '');
    assert.equal(parsed.pitfalls, '');
  });

  it('maps legacy three-section headings onto the standard slots', () => {
    const legacy = [
      '## 一、按任务类型选引擎与模型',
      '简单任务用轻量模型。',
      '',
      '## 二、节点摊平原则',
      '任务尽量跨节点摊平。',
      '',
      '## 三、已知坑与避雷',
      '避免在同一节点堆太多并发。',
    ].join('\n');

    const parsed = parseRoutingPolicySections(legacy);
    assert.equal(parsed.principles, '');
    assert.equal(parsed.benchmarks, '简单任务用轻量模型。');
    assert.equal(parsed.nodes, '任务尽量跨节点摊平。');
    assert.equal(parsed.cost, '');
    assert.equal(parsed.pitfalls, '避免在同一节点堆太多并发。');
    assert.equal(parsed.extra, '');

    const reserialized = serializeRoutingPolicySections(parsed);
    assert.equal(
      reserialized,
      [
        '## 二、Harness 与模型实测调度',
        '简单任务用轻量模型。',
        '',
        '## 三、节点分工与环境边界',
        '任务尽量跨节点摊平。',
        '',
        '## 五、踩坑避雷与补充经验',
        '避免在同一节点堆太多并发。',
      ].join('\n'),
    );
  });

  it('routes real-world heading variants into their standard slots (no extra)', () => {
    const markdown = [
      '## 一、路由与粒度原则',
      '小改走轻量模型。',
      '',
      '## 二、Harness × 模型实测结论',
      'Codex 审查稳定。',
      '',
      '## 三、节点分工',
      'Windows 节点负责打包。',
      '',
      '## 四、成本与预算策略',
      '单日 Token 预算上限 200 万。',
      '',
      '## 四、硬禁忌',
      '禁止跳过类型检查直接收尾。',
    ].join('\n');

    const parsed = parseRoutingPolicySections(markdown);
    assert.equal(parsed.principles, '小改走轻量模型。');
    assert.equal(parsed.benchmarks, 'Codex 审查稳定。');
    assert.equal(parsed.nodes, 'Windows 节点负责打包。');
    assert.equal(parsed.cost, '单日 Token 预算上限 200 万。');
    assert.equal(parsed.pitfalls, '禁止跳过类型检查直接收尾。');
    assert.equal(parsed.extra, '');

    const serialized = serializeRoutingPolicySections(parsed);
    assert.equal(
      serialized,
      [
        '## 一、调度原则与思路',
        '小改走轻量模型。',
        '',
        '## 二、Harness 与模型实测调度',
        'Codex 审查稳定。',
        '',
        '## 三、节点分工与环境边界',
        'Windows 节点负责打包。',
        '',
        '## 四、成本与预算策略',
        '单日 Token 预算上限 200 万。',
        '',
        '## 五、踩坑避雷与补充经验',
        '禁止跳过类型检查直接收尾。',
      ].join('\n'),
    );
    // Lossless + stable across repeated round-trips.
    const reparsed = parseRoutingPolicySections(serialized);
    assert.deepEqual(reparsed, parsed);
    assert.equal(serializeRoutingPolicySections(reparsed), serialized);
  });

  it('recognizes cost / pitfalls synonyms individually', () => {
    const cases: { heading: string; key: keyof ReturnType<typeof parseRoutingPolicySections> }[] = [
      { heading: '## 成本控制', key: 'cost' },
      { heading: '## 预算与定价', key: 'cost' },
      { heading: '## 单价与费用', key: 'cost' },
      { heading: '## 禁忌清单', key: 'pitfalls' },
      { heading: '## 红线', key: 'pitfalls' },
      { heading: '## 补充经验', key: 'pitfalls' },
      { heading: '## 路由原则', key: 'principles' },
      { heading: '## 粒度原则', key: 'principles' },
    ];
    for (const { heading, key } of cases) {
      const parsed = parseRoutingPolicySections(`${heading}\n正文`);
      assert.equal(parsed[key], '正文', `${heading} should map to ${key}`);
      assert.equal(parsed.extra, '', `${heading} should not fall into extra`);
    }
  });

  it('matches English / unnumbered headings gently', () => {
    const markdown = [
      '## 1. Routing Principles',
      'Prefer cheap models for simple edits.',
      '',
      '## 2. Harness & Model Benchmarks',
      'Measured on the benchmark suite.',
      '',
      '## 3. Node Roles & Environment Boundaries',
      'Windows node handles packaging.',
      '',
      '## 4. Cost & Budget Policy',
      'Cap daily token spend.',
      '',
      '## 5. Pitfalls & Lessons Learned',
      'Do not batch GUI screenshots on CI.',
    ].join('\n');

    const parsed = parseRoutingPolicySections(markdown);
    assert.equal(parsed.principles, 'Prefer cheap models for simple edits.');
    assert.equal(parsed.benchmarks, 'Measured on the benchmark suite.');
    assert.equal(parsed.nodes, 'Windows node handles packaging.');
    assert.equal(parsed.cost, 'Cap daily token spend.');
    assert.equal(parsed.pitfalls, 'Do not batch GUI screenshots on CI.');
    assert.equal(parsed.extra, '');
  });

  it('preserves preamble, custom ## sections and heading-less plain text in extra', () => {
    const markdown = [
      '全局说明：以下内容由团队维护。',
      '',
      '## 一、调度原则与思路',
      '原则正文。',
      '',
      '## 六、团队自定义规范',
      '自定义段落正文。',
      '',
      '### 子标题保留',
      '子标题正文。',
    ].join('\n');

    const parsed = parseRoutingPolicySections(markdown);
    assert.equal(parsed.principles, '原则正文。');
    assert.equal(parsed.extra, [
      '全局说明：以下内容由团队维护。',
      '',
      '## 六、团队自定义规范',
      '自定义段落正文。',
      '',
      '### 子标题保留',
      '子标题正文。',
    ].join('\n'));

    const serialized = serializeRoutingPolicySections(parsed);
    assert.equal(
      serialized,
      [
        '## 一、调度原则与思路',
        '原则正文。',
        '',
        '全局说明：以下内容由团队维护。',
        '',
        '## 六、团队自定义规范',
        '自定义段落正文。',
        '',
        '### 子标题保留',
        '子标题正文。',
      ].join('\n'),
    );
    const reparsed = parseRoutingPolicySections(serialized);
    assert.ok(reparsed.extra.includes('## 六、团队自定义规范'));
    assert.ok(serialized.includes('全局说明：以下内容由团队维护。'));
    assert.ok(serialized.includes('原则正文。'));
    // Serialized output is stable on subsequent parse/serialize cycles.
    assert.equal(serializeRoutingPolicySections(reparsed), serialized);

    const plain = parseRoutingPolicySections('没有任何标题的纯文本内容。');
    assert.equal(plain.extra, '没有任何标题的纯文本内容。');
    assert.equal(plain.principles, '');
    assert.equal(serializeRoutingPolicySections(plain), '没有任何标题的纯文本内容。');
  });

  it('handles empty input', () => {
    const empty = parseRoutingPolicySections('');
    assert.deepEqual(empty, {
      principles: '',
      benchmarks: '',
      nodes: '',
      cost: '',
      pitfalls: '',
      extra: '',
    });
    assert.equal(serializeRoutingPolicySections(empty), '');
    assert.equal(serializeRoutingPolicySections(parseRoutingPolicySections('   \n\n  ')), '');
  });
});

describe('routing-policy-sections (ordered model)', () => {
  it('classifies the five canonical headings explicitly', () => {
    assert.equal(matchSlotId('核心原则'), 'principles');
    assert.equal(matchSlotId('选档参考（按复杂度与性价比弹性选档，不机械套死）'), 'models');
    assert.equal(matchSlotId('节点与硬红线'), 'nodes');
    assert.equal(matchSlotId('踩坑避雷与补充经验'), 'pitfalls');
    assert.equal(matchSlotId('任意自定义章节'), null);
  });

  it('keeps a real-world policy as three ordered independent cards', () => {
    const markdown = [
      '## 核心原则',
      '按风险定档选模型。',
      '',
      '## 选档参考（按复杂度与性价比弹性选档，不机械套死）',
      '简单任务走轻量模型。',
      '',
      '## 节点与硬红线',
      '无 GUI 节点只跑研发与 CI。',
    ].join('\n');

    const sections = parseRoutingPolicyOrdered(markdown);
    assert.equal(sections.length, 3);
    assert.deepEqual(
      sections.map((section, index) => [index, section.title, section.matchedSlotId]),
      [
        [0, '核心原则', 'principles'],
        [1, '选档参考（按复杂度与性价比弹性选档，不机械套死）', 'models'],
        [2, '节点与硬红线', 'nodes'],
      ],
    );
    assert.deepEqual(
      sections.map((section) => section.id),
      ['sec-0', 'sec-1', 'sec-2'],
    );
  });

  it('does not split on ## inside fenced code blocks', () => {
    const markdown = [
      '## 真实章节',
      '正文。',
      '',
      '```md',
      '## 代码块里的标题不是章节',
      '```',
      '',
      '~~~',
      '## 波浪线代码块也不是章节',
      '~~~',
      '',
      '## 第二章',
      '尾巴。',
    ].join('\n');

    const sections = parseRoutingPolicyOrdered(markdown);
    assert.equal(sections.length, 2);
    assert.equal(sections[0].title, '真实章节');
    assert.ok(sections[0].body.includes('## 代码块里的标题不是章节'));
    assert.ok(sections[0].body.includes('## 波浪线代码块也不是章节'));
    assert.equal(sections[1].title, '第二章');
  });

  it('keeps custom sections independent and in original order', () => {
    const markdown = [
      '## 任意自定义章节',
      '自定义正文。',
      '',
      '## 核心原则',
      '原则正文。',
    ].join('\n');

    const sections = parseRoutingPolicyOrdered(markdown);
    assert.equal(sections.length, 2);
    assert.equal(sections[0].matchedSlotId, null);
    assert.equal(sections[0].title, '任意自定义章节');
    assert.equal(sections[1].matchedSlotId, 'principles');

    assert.equal(serializeRoutingPolicyOrdered(sections), markdown);
  });

  it('round-trips preamble + multiple sections losslessly', () => {
    const markdown = [
      '前言说明：以下内容由团队维护。',
      '',
      '## 核心原则',
      '原则正文。',
      '',
      '## 任意自定义章节',
      '自定义正文第一段。',
      '',
      '自定义正文第二段。',
      '',
      '## 节点与硬红线',
      '节点正文。',
    ].join('\n');

    const sections = parseRoutingPolicyOrdered(markdown);
    assert.equal(sections[0].kind, 'preamble');
    assert.equal(sections[0].id, 'preamble');
    assert.equal(sections[0].title, '');
    assert.equal(sections[0].body, '前言说明：以下内容由团队维护。');
    assert.equal(sections.length, 4);

    const serialized = serializeRoutingPolicyOrdered(sections);
    assert.equal(serialized, markdown);
    assert.equal(serializeRoutingPolicyOrdered(parseRoutingPolicyOrdered(serialized)), serialized);
  });

  it('returns exactly the uncovered standard slots', () => {
    const sections = parseRoutingPolicyOrdered(
      ['## 核心原则', 'x', '', '## 节点与硬红线', 'y'].join('\n'),
    );
    assert.deepEqual(
      getMissingPolicySlots(sections).map((slot) => slot.id),
      ['models', 'cost', 'pitfalls'],
    );
    assert.deepEqual(
      ROUTING_POLICY_SLOTS.map((slot) => slot.id),
      ['principles', 'models', 'nodes', 'cost', 'pitfalls'],
    );
  });

  it('handles empty input and can drop heading-only sections on save', () => {
    assert.deepEqual(parseRoutingPolicyOrdered(''), []);
    assert.equal(serializeRoutingPolicyOrdered([]), '');

    const headingOnly = parseRoutingPolicyOrdered('## 只有标题');
    assert.equal(headingOnly.length, 1);
    assert.equal(serializeRoutingPolicyOrdered(headingOnly), '## 只有标题');
    assert.equal(serializeRoutingPolicyOrdered(headingOnly, { includeEmpty: false }), '');
  });
});
