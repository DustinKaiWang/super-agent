import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  boundErrorDetail,
  formatOperatorErrorNotificationBody,
  redactErrorSecrets,
  summarizeOperatorError,
} from '../src/error-format.ts';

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

// ---------------------------------------------------------------------------
// redactErrorSecrets（规则 A~E）
// ---------------------------------------------------------------------------

test('Rule A: Bearer / Basic token 保留 scheme 与原空白，仅替换 token', () => {
  const cases: Array<[string, string]> = [
    ['Authorization: Bearer sk-12345678abcd', 'Authorization: Bearer [REDACTED]'],
    ['authorization: bearer abcdefgh12345678', 'authorization: bearer [REDACTED]'],
    ['Authorization: Basic dXNlcjpwYXNzd29yZA==', 'Authorization: Basic [REDACTED]'],
    ['Bearer   0123456789abcdef', 'Bearer   [REDACTED]'],
    ['curl -H "Authorization: Bearer tok_abcdefgh123" url', 'curl -H "Authorization: Bearer [REDACTED]" url'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(redactErrorSecrets(input), expected, `输入: ${input}`);
  }
});

test('Rule A 反例: 短 token（< 8）不脱敏', () => {
  assert.equal(redactErrorSecrets('Bearer short'), 'Bearer short');
  assert.equal(redactErrorSecrets('Basic 1234567'), 'Basic 1234567');
  assert.equal(redactErrorSecrets('Bearer short 后续内容'), 'Bearer short 后续内容');
});

test('Rule B: 常见前缀密钥整体替换为 [REDACTED]', () => {
  const secrets = [
    'sk-12345678abcd',
    'sk-ant-1234567890ab',
    'sk-proj-abcdefghijkl',
    'ghp_abcdefghij1234567890',
    'xoxb-1234567890abcdef',
  ];
  for (const secret of secrets) {
    assert.equal(redactErrorSecrets(`request failed using ${secret} for model`), 'request failed using [REDACTED] for model', `密钥: ${secret}`);
  }
});

test('Rule B 反例: 长度不足 / 粘连标识符不脱敏', () => {
  assert.equal(redactErrorSecrets('sk-short'), 'sk-short');
  assert.equal(redactErrorSecrets('xoxb-123'), 'xoxb-123');
  assert.equal(redactErrorSecrets('Tasksk-1234567890abcdef'), 'Tasksk-1234567890abcdef');
  assert.equal(redactErrorSecrets('disk-1234567890abcdef'), 'disk-1234567890abcdef');
});

test('Rule C: URL userinfo 凭证替换为 [REDACTED]', () => {
  assert.equal(
    redactErrorSecrets('fetch https://user:pass@api.example.com/v1 failed'),
    'fetch https://[REDACTED]@api.example.com/v1 failed',
  );
  assert.equal(redactErrorSecrets('http://tok123@host/p'), 'http://[REDACTED]@host/p');
  assert.equal(redactErrorSecrets('ws://user:pw@ws.example.com/sock'), 'ws://[REDACTED]@ws.example.com/sock');
  assert.equal(redactErrorSecrets('wss://token@ws.example.com'), 'wss://[REDACTED]@ws.example.com');
});

test('Rule C 反例: 不误伤邮箱与作用域包名', () => {
  const safe = [
    '联系 dev@example.com 处理',
    '安装 @super-agent/server 失败',
    'pnpm add @super-agent/cli @types/node',
    'https://api.example.com/v1/users 请求失败',
    'http://example.com:8080/health',
  ];
  for (const input of safe) {
    assert.equal(redactErrorSecrets(input), input, `不应改动: ${input}`);
  }
});

test('Rule D: URL Query 敏感参数值替换为 [REDACTED]', () => {
  assert.equal(
    redactErrorSecrets('GET https://api.example.com/v1?api_key=abc123&foo=bar'),
    'GET https://api.example.com/v1?api_key=[REDACTED]&foo=bar',
  );
  assert.equal(redactErrorSecrets('/v1?apikey=abc123'), '/v1?apikey=[REDACTED]');
  assert.equal(redactErrorSecrets('/v1?token=t0k3n'), '/v1?token=[REDACTED]');
  assert.equal(redactErrorSecrets('/v1?a=1&access_token=xyz789&b=2'), '/v1?a=1&access_token=[REDACTED]&b=2');
  assert.equal(redactErrorSecrets('/v1?secret=s3cr3t#frag'), '/v1?secret=[REDACTED]#frag');
  assert.equal(redactErrorSecrets('/v1?Password=hunter2&x=1'), '/v1?Password=[REDACTED]&x=1');
  assert.equal(redactErrorSecrets("url='/v1?token=abc123'"), "url='/v1?token=[REDACTED]'");
});

test('Rule D 反例: 前缀相似参数名 / 非 ?& 位置不误伤', () => {
  const safe = [
    '/v1?tokenizer=cl100k&foo=bar',
    '/v1?tokens=1000',
    '/v1?api_key=',
    '查表 api_key=abc123 不含 ? 或 & 前缀',
    '/v1?my_token=abc123',
  ];
  for (const input of safe) {
    assert.equal(redactErrorSecrets(input), input, `不应改动: ${input}`);
  }
});

test('Rule E: 空串 / 普通文本 / 路径 / 行号保持原样', () => {
  assert.equal(redactErrorSecrets(''), '');
  const safe = [
    'Error: connect ECONNREFUSED 127.0.0.1:5432',
    '执行异常 (API_ERROR): 400 Bad Request',
    '    at fn (apps/server/src/error-format.ts:42:17)',
    'C:\\repo\\apps\\server\\src\\error-format.ts:12:3',
    '已完成任务\n改动文件: apps/server/src/error-format.ts\n验证: typecheck 通过',
    '已脱敏的 [REDACTED] 保持不变',
  ];
  for (const input of safe) {
    assert.equal(redactErrorSecrets(input), input, `不应改动: ${input}`);
  }
});

test('Rule E: 幂等性 redactErrorSecrets(redactErrorSecrets(s)) === redactErrorSecrets(s)', () => {
  const inputs = [
    '',
    'Authorization: Bearer sk-12345678abcd',
    'Authorization: Basic dXNlcjpwYXNzd29yZA==',
    'Bearer short',
    'key=sk-ant-1234567890ab key2=ghp_abcdefghij1234567890 key3=xoxb-1234567890abcdef',
    'fetch https://user:pass@api.example.com/v1?api_key=abc123&token=xyz',
    'GET https://api.example.com/v1?api_key=abc123&foo=bar',
    'dev@example.com @super-agent/server',
    'https://example.com/?token=abc#frag',
  ];
  for (const input of inputs) {
    const once = redactErrorSecrets(input);
    const twice = redactErrorSecrets(once);
    assert.equal(twice, once, `不满足幂等: ${input}`);
  }
});

// ---------------------------------------------------------------------------
// 与 summarizeOperatorError / boundErrorDetail 的联动
// ---------------------------------------------------------------------------

test('summarizeOperatorError 优先脱敏后再去重合并（仅密钥不同的重复行归一化）', () => {
  const raw = [
    'Authorization: Bearer sk-12345678abcd',
    'Error: 401 unauthorized api_key=sk-aaaaaaaaaaaa',
    'Error: 401 unauthorized api_key=sk-bbbbbbbbbbbb',
    'Error: 401 unauthorized api_key=sk-cccccccccccc',
  ].join('\n');
  const out = summarizeOperatorError(raw, 800);
  assert.ok(out.includes('Authorization: Bearer [REDACTED]'), `应保留脱敏后的 Authorization 行: ${out}`);
  assert.ok(!out.includes('sk-'), `不应残留密钥: ${out}`);
  assert.match(out, /Error: 401 unauthorized api_key=\[REDACTED\] \(×3\)/, `仅密钥不同的行应合并: ${out}`);
});

test('summarizeOperatorError 在截断之前完成脱敏，避免截出半截密钥', () => {
  const secret = 'sk-1234567890abcdefghij';
  const raw = `E: ${'a'.repeat(40)} ${secret}`;
  const out = summarizeOperatorError(raw, 50);
  assert.ok(out.length <= 50, `应 <= 50 字符，实际 ${out.length}`);
  assert.ok(!out.includes('sk-'), `不应残留密钥片段: ${out}`);
  assert.ok(!out.includes('1234567890'), `不应截出半截密钥: ${out}`);

  // 同一输入放宽限长时，脱敏结果完整可读
  const wide = summarizeOperatorError(raw, 200);
  assert.ok(wide.includes('[REDACTED]'), `放宽限长后应包含 [REDACTED]: ${wide}`);
  assert.ok(!wide.includes('1234567890'), `不应残留密钥: ${wide}`);
});

test('boundErrorDetail 同样脱敏并保持硬限长', () => {
  const raw = [
    'POST https://user:pass@api.example.com/v1?api_key=abc123&foo=bar',
    'Authorization: Bearer sk-12345678abcd',
    'token=ghp_abcdefghij1234567890',
  ].join('\n');
  const out = boundErrorDetail(raw, 4096);
  assert.equal(
    out,
    [
      'POST https://[REDACTED]@api.example.com/v1?api_key=[REDACTED]&foo=bar',
      'Authorization: Bearer [REDACTED]',
      'token=[REDACTED]',
    ].join('\n'),
  );
  assert.ok(!out.includes('abc123') && !out.includes('user:pass') && !out.includes('ghp_'));
  assert.ok(boundErrorDetail(raw, 4096).length <= 4096);
});

test('原有脱敏无关行为不变：空输入与内部栈剥离', () => {
  assert.equal(redactErrorSecrets(''), '');
  const raw = ['Error: sk-12345678abcd leaked', '    at foo (C:\\repo\\node_modules\\@anthropic-ai\\sdk\\client.js:1:17)'].join('\n');
  const out = summarizeOperatorError(raw, 800);
  assert.equal(out, 'Error: [REDACTED] leaked');
});
