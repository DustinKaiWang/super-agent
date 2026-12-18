import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boundErrorDetail, formatOperatorErrorNotificationBody, summarizeOperatorError } from '../src/error-format.ts';

const HEADER =
  '执行异常 (API_ERROR): 400 {"type":"error","error":{"type":"invalid_request_error","message":"claude-haiku 请求失败"}}';

function buildHugeRaw(): string {
  const parts: string[] = [HEADER];

  // 大量 node_modules / .pnpm 内部调用栈帧
  for (let i = 0; i < 600; i += 1) {
    parts.push(`    at someInternalFn${i} (C:\\repo\\node_modules\\@anthropic-ai\\sdk\\client.js:${i}:17)`);
    parts.push(`    at async .pnpm\\@anthropic-ai+sdk@0.1.${i}\\node_modules\\@anthropic-ai\\sdk\\core.js:${i}:9`);
    parts.push('    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)');
    if (i % 3 === 0) parts.push(`Error: 400 Bad Request (attempt ${i})`);
    if (i % 5 === 0) parts.push(`Error: 1P event logging: ${i} events failed to export`);
  }
  return parts.join('\n');
}

test('summarizeOperatorError 压缩 100KB 重复错误日志', () => {
  const raw = buildHugeRaw();
  assert.ok(raw.length > 100_000, `原始日志应超过 100KB，实际 ${raw.length}`);

  const out = summarizeOperatorError(raw, 800);

  // 严格硬限长
  assert.ok(out.length <= 800, `输出应 <= 800 字符，实际 ${out.length}`);
  // 保留首行核心错误
  assert.ok(out.startsWith('执行异常 (API_ERROR):'), `首行应保留核心错误，实际开头: ${out.slice(0, 80)}`);
  // 去重并标注重复次数
  assert.match(out, /\(×\d+\)/);
  // 剥离 node_modules / .pnpm 内部栈帧
  assert.ok(!out.includes('node_modules'), '输出不应包含 node_modules 栈帧');
  assert.ok(!out.includes('.pnpm'), '输出不应包含 .pnpm 栈帧');
  assert.ok(!out.includes('processTicksAndRejections'), '输出不应包含内部任务调度栈帧');
});

test('summarizeOperatorError 对数字归一化后的近似重复行合并计数', () => {
  const raw = [HEADER, 'Error: 1P event logging: 1 events failed to export', 'Error: 1P event logging: 2 events failed to export', 'Error: 1P event logging: 18 events failed to export'].join('\n');
  const out = summarizeOperatorError(raw, 800);
  assert.match(out, /1P event logging: .* \(×3\)/);
});

test('summarizeOperatorError 不破坏普通多行摘要', () => {
  const raw = '已完成任务\n改动文件: apps/server/src/error-format.ts\n验证: typecheck 通过';
  const out = summarizeOperatorError(raw, 800);
  assert.equal(out, raw);
});

test('boundErrorDetail 去重并硬限长 4096', () => {
  const raw = buildHugeRaw();
  const out = boundErrorDetail(raw, 4096);
  assert.ok(out.length <= 4096, `输出应 <= 4096 字符，实际 ${out.length}`);
  assert.ok(out.startsWith('执行异常 (API_ERROR):'));
});

test('空输入返回空字符串', () => {
  assert.equal(summarizeOperatorError(''), '');
  assert.equal(boundErrorDetail(''), '');
});

test('formatOperatorErrorNotificationBody 按错误码映射中文摘要且总长 <= 60', () => {
  const cases: Array<[string, string]> = [
    ['SDK_ERROR', '连接中断'],
    ['CLI_EXIT_ERROR', '引擎进程异常退出'],
    ['API_ERROR', '模型服务异常/限流'],
    ['IDLE_TIMEOUT', '模型长时间无响应'],
    [' api_error ', '模型服务异常/限流'],
    ['PATROL_ABORT', '运行失败'],
    ['', '运行失败'],
  ];
  for (const [code, expected] of cases) {
    const body = formatOperatorErrorNotificationBody(code);
    assert.ok(body.includes(expected), `${code} 应包含 ${expected}，实际: ${body}`);
    assert.ok(body.length <= 60, `${code} 通知正文应 <= 60 字符，实际 ${body.length}: ${body}`);
    assert.ok(!body.includes('CODEX_HOME') && !body.includes('node_modules'), '不应包含原始报错细节');
  }
});
