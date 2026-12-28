#!/usr/bin/env node
/**
 * CSS Design Token 守卫（零依赖，Node >= 22）
 *
 * 扫描 apps/web/src/**\/*.css，统计 4 类规范指标（见 docs/ui-premium-design-plan.md §6 / §9）：
 *   1. 非白名单文件里的硬编码 #hex 色值
 *   2. 半号字号 font-size: N.5px
 *   3. 禁用字重 font-weight: 650 | 700
 *   4. --font-mono 使用总次数（§9 阈值 <= 15）
 *
 * 用法：
 *   node scripts/check-css-tokens.mjs            # 报告模式，始终 exit 0（便于巡检）
 *   node scripts/check-css-tokens.mjs --strict    # 存在 1/2/3 类违规时 exit 1（接入 CI）
 *
 * 白名单：tokens.css（唯一变量源）、fonts.css（@font-face 声明）。
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import process from 'node:process';

const ROOT = process.cwd();
const SCAN_DIR = join(ROOT, 'apps', 'web', 'src');
const WHITELIST = new Set(['tokens.css', 'fonts.css']);

/** §9 验收阈值 */
const MONO_USAGE_LIMIT = 15;
const TOKENS_HEX_LIMIT = 25;

const STRICT = process.argv.slice(2).includes('--strict');

/** 指标模式 */
const PATTERNS = {
  hex: /(?<![\w-])#[0-9a-fA-F]{3,8}\b/g,
  halfFont: /font-size\s*:\s*\d+\.5px/g,
  weight: /font-weight\s*:\s*(?:650|700)\b/g,
  mono: /--font-mono\b/g,
};

/** 递归收集 css 文件（确定性排序） */
function collectCssFiles(dir) {
  const out = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
      out.push(...collectCssFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.css')) {
      out.push(full);
    }
  }
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * 去除注释与 data: URI，避免把注释文案 / 内联 SVG 里的色值算成违规。
 * 返回 { text, lineMap }：lineMap[i] = 清洗后第 i 个字符在原文件中的行号（用于定位）。
 */
function sanitize(source) {
  const src = source.replace(/\r\n?/g, '\n');
  let out = '';
  const lineMap = [];
  let line = 1;
  let i = 0;

  const push = (ch) => {
    out += ch;
    lineMap.push(line);
    if (ch === '\n') line += 1;
  };

  while (i < src.length) {
    // 注释 /* ... */
    if (src[i] === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? src.length : end + 2;
      // 保留换行，避免行号错位
      for (let k = i; k < stop; k += 1) {
        if (src[k] === '\n') {
          out += '\n';
          lineMap.push(line);
          line += 1;
        }
      }
      i = stop;
      continue;
    }

    // url(data:...)
    if ((src[i] === 'u' || src[i] === 'U') && /^url\(/i.test(src.slice(i, i + 4))) {
      let k = i + 4;
      while (k < src.length && /\s/.test(src[k])) k += 1;
      const quote = src[k] === '"' || src[k] === "'" ? src[k] : '';
      const bodyStart = quote ? k + 1 : k;
      if (/^data:/i.test(src.slice(bodyStart, bodyStart + 5))) {
        const close = quote ? `${quote})` : ')';
        // 数据 URI 可能跨行；用简单状态机找到真正的结束位置
        let end = bodyStart;
        while (end < src.length) {
          if (src.startsWith(close, end)) {
            end += close.length;
            break;
          }
          if (src[end] === ')') {
            end += 1;
            break;
          }
          end += 1;
        }
        for (let k2 = i; k2 < end; k2 += 1) {
          if (src[k2] === '\n') {
            out += '\n';
            lineMap.push(line);
            line += 1;
          }
        }
        i = end;
        continue;
      }
    }

    push(src[i]);
    i += 1;
  }

  return { text: out, lineMap };
}

/** 终端显示宽度（CJK 全角按 2 列） */
function displayWidth(str) {
  let width = 0;
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    const wide =
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x20000 && cp <= 0x3fffd);
    width += wide ? 2 : 1;
  }
  return width;
}

function padEndWide(str, width) {
  const gap = width - displayWidth(str);
  return gap > 0 ? str + ' '.repeat(gap) : str;
}

function padStartWide(str, width) {
  const gap = width - displayWidth(str);
  return gap > 0 ? ' '.repeat(gap) + str : str;
}

function countMatches(text, pattern) {
  const matches = [...text.matchAll(pattern)];
  return matches;
}

function main() {
  const files = collectCssFiles(SCAN_DIR);
  const rel = (abs) => relative(ROOT, abs).split(sep).join('/');

  const stats = [];
  const violations = [];
  let tokensHexTotal = null;

  for (const abs of files) {
    const path = rel(abs);
    const name = abs.split(sep).pop();
    const isWhitelisted = WHITELIST.has(name);

    const raw = readFileSync(abs, 'utf8');
    const { text, lineMap } = sanitize(raw);

    const hex = countMatches(text, PATTERNS.hex);
    const halfFont = countMatches(text, PATTERNS.halfFont);
    const weight = countMatches(text, PATTERNS.weight);
    const mono = countMatches(text, PATTERNS.mono);

    if (isWhitelisted && name === 'tokens.css') {
      tokensHexTotal = hex.length;
    }

    if (isWhitelisted) {
      stats.push({ path, isWhitelisted, hex: hex.length, halfFont: 0, weight: 0, mono: mono.length });
      continue;
    }

    stats.push({
      path,
      isWhitelisted,
      hex: hex.length,
      halfFont: halfFont.length,
      weight: weight.length,
      mono: mono.length,
    });

    const record = (kind, matches) => {
      for (const m of matches) {
        const line = lineMap[m.index] ?? 0;
        violations.push({ path, line, kind, snippet: m[0] });
      }
    };
    record('hex', hex);
    record('half-font-size', halfFont);
    record('font-weight', weight);
  }

  // 规范指标 1/2/3 只统计非白名单文件（tokens.css 是唯一变量源，fonts.css 为 @font-face 声明）
  const total = stats.reduce(
    (acc, s) => ({
      hex: acc.hex + (s.isWhitelisted ? 0 : s.hex),
      halfFont: acc.halfFont + s.halfFont,
      weight: acc.weight + s.weight,
      mono: acc.mono + s.mono,
      monoWithWhitelist: acc.monoWithWhitelist + s.mono,
    }),
    { hex: 0, halfFont: 0, weight: 0, mono: 0, monoWithWhitelist: 0 },
  );

  // --font-mono 使用次数：只统计非白名单文件（tokens.css 内是变量声明本身）
  const monoUsage = stats.filter((s) => !s.isWhitelisted).reduce((n, s) => n + s.mono, 0);

  // ───────────── 输出 ─────────────
  const line = '─'.repeat(78);
  console.log('CSS Design Token 守卫 · 扫描 apps/web/src/**/*.css');
  console.log(`模式: ${STRICT ? 'strict（违规 exit 1）' : 'report（始终 exit 0）'}`);
  console.log(`白名单（跳过违规统计）: ${[...WHITELIST].join(', ')}`);
  console.log(`扫描文件: ${files.length} 个（客户端脚本 ${stats.filter((s) => !s.isWhitelisted).length} 个）`);
  console.log('');

  console.log('分文件统计');
  console.log(line);
  const PATH_W = Math.max(34, ...stats.map((s) => displayWidth(s.path))) + 2;
  const header =
    padEndWide('文件', PATH_W) +
    padStartWide('hex', 6) +
    padStartWide('半号字号', 10) +
    padStartWide('w650/700', 10) +
    padStartWide('mono', 6);
  console.log(header);
  console.log(line);
  for (const s of stats) {
    const mark = s.isWhitelisted ? ' (白名单)' : '';
    console.log(
      padEndWide(s.path + mark, PATH_W) +
        padStartWide(String(s.hex), 6) +
        padStartWide(String(s.halfFont), 10) +
        padStartWide(String(s.weight), 10) +
        padStartWide(String(s.mono), 6),
    );
  }
  console.log(line);
  console.log(
    padEndWide('合计（hex/半号字号/字重仅计非白名单）', PATH_W) +
      padStartWide(String(total.hex), 6) +
      padStartWide(String(total.halfFont), 10) +
      padStartWide(String(total.weight), 10) +
      padStartWide(String(total.monoWithWhitelist), 6),
  );
  console.log('');

  console.log('规范指标（§9 验收）');
  console.log(line);
  const flag = (ok) => (ok ? 'OK' : 'FAIL');
  console.log(`1. 硬编码 #hex（非白名单）      : ${total.hex} 处   [${flag(total.hex === 0)}]  目标 0`);
  console.log(`2. 半号字号 font-size: N.5px    : ${total.halfFont} 处   [${flag(total.halfFont === 0)}]  目标 0`);
  console.log(`3. 禁用字重 font-weight 650/700 : ${total.weight} 处   [${flag(total.weight === 0)}]  目标 0`);
  console.log(
    `4. --font-mono 使用次数         : ${monoUsage} / ${MONO_USAGE_LIMIT}   [${flag(
      monoUsage <= MONO_USAGE_LIMIT,
    )}]  阈值 <= ${MONO_USAGE_LIMIT}`,
  );
  if (tokensHexTotal !== null) {
    console.log(
      `   （参考）tokens.css hex 色值数 : ${tokensHexTotal} / ${TOKENS_HEX_LIMIT}   [${flag(
        tokensHexTotal <= TOKENS_HEX_LIMIT,
      )}]  阈值 <= ${TOKENS_HEX_LIMIT}`,
    );
  }
  console.log('');

  if (violations.length > 0) {
    console.log(`违规明细（前 ${Math.min(violations.length, 30)} / ${violations.length} 条）`);
    console.log(line);
    for (const v of violations.slice(0, 30)) {
      console.log(`${v.path}:${v.line}  [${v.kind}]  ${v.snippet.trim()}`);
    }
    if (violations.length > 30) console.log(`… 另有 ${violations.length - 30} 条未列出`);
    console.log('');
  }

  const monoFiles = stats.filter((s) => !s.isWhitelisted && s.mono > 0);
  if (monoFiles.length > 0) {
    console.log('--font-mono 使用分布');
    console.log(line);
    for (const s of monoFiles) console.log(`${s.path}  ${s.mono} 次`);
    console.log('');
  }

  const hardFail = total.hex > 0 || total.halfFont > 0 || total.weight > 0;
  if (STRICT && hardFail) {
    console.error('✗ strict 模式：存在硬编码色值 / 半号字号 / 禁用字重，请改用 tokens.css 变量。');
    process.exit(1);
  }

  const monoOver = monoUsage > MONO_USAGE_LIMIT;
  const summary = hardFail
    ? '存在待清理的硬编码' + (STRICT ? '' : '（报告模式不阻塞）')
    : monoOver
      ? '硬编码 3 项达标；--font-mono 超阈值（仅提示，不阻塞）'
      : '4 项指标全部达标';
  console.log(`结果: ${summary}${STRICT ? '' : ' · exit 0'}`);
  process.exit(0);
}

main();
