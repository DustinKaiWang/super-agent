import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import {
  parseRoutingPolicySections,
  serializeRoutingPolicySections,
  ROUTING_POLICY_SECTION_DEFS,
} from '../src/lib/routing-policy-sections.ts';

describe('routing-policy-sections', () => {
  it('parses standard four sections and round-trips cleanly', () => {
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
      '## 四、踩坑避雷与补充经验',
      '不要用某引擎跑长上下文。',
    ].join('\n');

    const parsed = parseRoutingPolicySections(markdown);
    assert.deepEqual(parsed, {
      principles: '按风险定档选择模型。',
      benchmarks: 'Claude Code 工具调用稳定。',
      nodes: '无 GUI 节点只跑研发与 CI。',
      pitfalls: '不要用某引擎跑长上下文。',
      extra: '',
    });

    const serialized = serializeRoutingPolicySections(parsed);
    assert.equal(serialized, markdown);
    // Idempotent: parse → serialize → parse → serialize stays identical.
    assert.equal(serializeRoutingPolicySections(parseRoutingPolicySections(serialized)), serialized);
  });

  it('only emits non-empty sections and normalizes extra blank lines', () => {
    const serialized = serializeRoutingPolicySections({
      principles: '  原则一\n\n\n原则二  ',
      benchmarks: '',
      nodes: '节点说明',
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
        '## 四、踩坑避雷与补充经验',
        '避免在同一节点堆太多并发。',
      ].join('\n'),
    );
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
      '## 4. Pitfalls & Lessons Learned',
      'Do not batch GUI screenshots on CI.',
    ].join('\n');

    const parsed = parseRoutingPolicySections(markdown);
    assert.equal(parsed.principles, 'Prefer cheap models for simple edits.');
    assert.equal(parsed.benchmarks, 'Measured on the benchmark suite.');
    assert.equal(parsed.nodes, 'Windows node handles packaging.');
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
      '## 五、团队自定义规范',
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
      '## 五、团队自定义规范',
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
        '## 五、团队自定义规范',
        '自定义段落正文。',
        '',
        '### 子标题保留',
        '子标题正文。',
      ].join('\n'),
    );
    const reparsed = parseRoutingPolicySections(serialized);
    assert.ok(reparsed.extra.includes('## 五、团队自定义规范'));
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
      pitfalls: '',
      extra: '',
    });
    assert.equal(serializeRoutingPolicySections(empty), '');
    assert.equal(serializeRoutingPolicySections(parseRoutingPolicySections('   \n\n  ')), '');
  });
});
