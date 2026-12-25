/**
 * file-inspector / Wave 1B —— render-pdf 单测（全部真跑）
 *
 * 在 os.tmpdir() 下用 `uv run --with pymupdf` 现场生成 1 份 3 页真实 PDF：
 *   - 第 1 页：纯文字（英文 + 数字指标，无图片、无矢量绘图）
 *   - 第 2 页：图文混排（文字 + 16 个矩形/圆/线条矢量绘图 + 1 张 64x64 真实像素 PNG）
 *   - 第 3 页：纯图页（无文字，整页嵌入一张真实像素 PNG）
 * 然后经真实子进程调用 render-pdf.mjs（uv → pymupdf 后端）验证页级画像、关键词命中、
 * 高清 PNG 渲染、归一化裁剪与 --max-pages 安全上限拦截，最后清理全部临时目录。
 */

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { profilePdf, renderPdf } from './render-pdf.mjs';

const SCRIPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'render-pdf.mjs');
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EXEC_TIMEOUT_MS = 180_000;

/** 用 PyMuPDF 现场生成 3 页测试 PDF 的 Python 源码。 */
const GENERATOR_PY = `
import sys
import fitz

out_path = sys.argv[1]
doc = fitz.open()

# ---------- Page 1: pure text (no image, no vector drawings) ----------
p1 = doc.new_page(width=595, height=842)
text1 = (
    "Quarterly Revenue Report 2026\\n"
    "Total revenue: 1,234,567 USD\\n"
    "Year over year growth: 12.5 percent\\n"
    "Operating margin: 23.4 percent\\n"
    "Net income: 456,789 USD\\n"
    "Prepared for the annual review meeting.\\n"
)
rc1 = p1.insert_textbox(fitz.Rect(72, 72, 523, 420), text1, fontsize=14, fontname="helv")
if rc1 < 0:
    raise SystemExit("page1 text did not fit: %s" % rc1)

# ---------- Page 2: mixed text + vector drawings + real pixel image ----------
p2 = doc.new_page(width=595, height=842)
text2 = (
    "Regional Sales Chart\\n"
    "Sales figures for Q4 2026\\n"
    "North: 320000, South: 280000, East: 410000\\n"
)
rc2 = p2.insert_textbox(fitz.Rect(72, 60, 523, 200), text2, fontsize=13, fontname="helv")
if rc2 < 0:
    raise SystemExit("page2 text did not fit: %s" % rc2)

# 6 rectangles + 4 circles + 6 lines = 16 vector drawings (>= dense threshold 15)
for i in range(6):
    p2.draw_rect(
        fitz.Rect(72 + i * 60, 280, 120 + i * 60, 400),
        color=(0.2, 0.3, 0.6),
        fill=(0.7, 0.8, 0.95),
        width=1,
    )
for i in range(4):
    p2.draw_circle(fitz.Point(130 + i * 90, 470), 22, color=(0.8, 0.2, 0.2), width=1.5)
for i in range(6):
    p2.draw_line(fitz.Point(72, 540 + i * 10), fitz.Point(500, 540 + i * 10), color=(0.1, 0.1, 0.1), width=0.8)

# Real 64x64 RGB pixel image encoded as PNG bytes
samples = bytes([200, 80, 60] * (64 * 64))
pix = fitz.Pixmap(fitz.csRGB, 64, 64, samples, False)
png_bytes = pix.tobytes("png")
p2.insert_image(fitz.Rect(360, 620, 500, 760), stream=png_bytes)

# ---------- Page 3: image only (no text) ----------
p3 = doc.new_page(width=595, height=842)
p3.insert_image(fitz.Rect(72, 72, 523, 700), stream=png_bytes)

doc.save(out_path)
doc.close()
`;

function runCommand(command, args, options = {}) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        windowsHide: true,
        timeout: EXEC_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
        ...options,
      },
      (error, stdout, stderr) => {
        resolve({
          exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          error,
        });
      },
    );
  });
}

async function runCli(args) {
  const res = await runCommand(process.execPath, [SCRIPT_PATH, ...args]);
  const lines = res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  let json = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].startsWith('{')) continue;
    try {
      json = JSON.parse(lines[i]);
      break;
    } catch {
      // keep scanning upward
    }
  }
  return { ...res, json };
}

function assertPngFile(filePath, expectedBytes) {
  assert.ok(fs.existsSync(filePath), `PNG 应存在: ${filePath}`);
  const buf = fs.readFileSync(filePath);
  assert.ok(buf.length > 0, 'PNG 文件不应为空');
  assert.equal(buf.subarray(0, 8).compare(PNG_SIGNATURE), 0, `文件头应为 PNG 签名: ${filePath}`);
  if (expectedBytes !== undefined) assert.equal(buf.length, expectedBytes, '字节数应与 JSON 报告一致');
  return buf;
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-render-pdf-test-'));
const pdfPath = path.join(tmpRoot, 'sample.pdf');

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

before(async () => {
  const gen = await runCommand('uv', ['run', '--with', 'pymupdf', 'python', '-c', GENERATOR_PY, pdfPath], {
    cwd: tmpRoot,
  });
  if (!fs.existsSync(pdfPath)) {
    throw new Error(
      `测试 PDF 生成失败（exit=${gen.exitCode}）\nstdout: ${gen.stdout}\nstderr: ${gen.stderr}`,
    );
  }
  assert.ok(fs.statSync(pdfPath).size > 500, '生成的测试 PDF 应有实际内容');
});

/* -------------------------------------------------------------------------- */
/* profile                                                                     */
/* -------------------------------------------------------------------------- */

test('profile: 3 页 kind 依次识别为 text / mixed / image', async () => {
  const res = await runCli(['profile', pdfPath]);
  assert.equal(res.exitCode, 0, `profile 应成功退出，stderr: ${res.stderr}`);
  assert.ok(res.json && res.json.ok === true, `应输出 ok:true JSON，stdout: ${res.stdout}`);
  assert.equal(res.stdout.trim().split(/\r?\n/).length, 1, '应只输出一行紧凑 JSON');

  const payload = res.json;
  assert.equal(payload.totalPages, 3);
  assert.equal(payload.scannedPages, 3);
  assert.equal(payload.pages.length, 3);
  assert.deepEqual(payload.pages.map((p) => p.page), [1, 2, 3]);
  assert.deepEqual(payload.pages.map((p) => p.kind), ['text', 'mixed', 'image']);
  assert.deepEqual(payload.summary, {
    textPages: 1,
    mixedPages: 1,
    imagePages: 1,
    emptyPages: 0,
    queryMatchedPages: 0,
  });

  const [p1, p2, p3] = payload.pages;
  // 第 1 页：纯文字、无图无矢量
  assert.ok(p1.textChars >= 30, `第 1 页文字量应 >= 30，实际 ${p1.textChars}`);
  assert.equal(p1.imageCount, 0);
  assert.equal(p1.vectorDrawings, 0);
  assert.equal(p1.widthPt, 595);
  assert.equal(p1.heightPt, 842);
  assert.match(p1.preview, /Quarterly Revenue Report 2026/);
  assert.ok(p1.preview.length <= 80, 'preview 不超过 80 字符');
  assert.ok(!/[\r\n]/.test(p1.preview), 'preview 应为单行');

  // 第 2 页：文字 + 矢量绘图 + 图片
  assert.ok(p2.textChars >= 30, `第 2 页文字量应 >= 30，实际 ${p2.textChars}`);
  assert.ok(p2.imageCount >= 1, `第 2 页应有图片，实际 ${p2.imageCount}`);
  assert.ok(p2.vectorDrawings >= 15, `第 2 页应有大量矢量绘图，实际 ${p2.vectorDrawings}`);

  // 第 3 页：无文字 + 图片
  assert.ok(p3.textChars < 30, `第 3 页文字量应 < 30，实际 ${p3.textChars}`);
  assert.ok(p3.imageCount >= 1, `第 3 页应有图片，实际 ${p3.imageCount}`);
  assert.equal(p3.kind, 'image');
});

test('profile --query: 大小写不敏感命中计数与 queryMatchedPages', async () => {
  const resLower = await runCli(['profile', pdfPath, '--query', 'revenue']);
  assert.equal(resLower.exitCode, 0, `profile --query 应成功，stderr: ${resLower.stderr}`);
  const lower = resLower.json;
  assert.ok(lower.ok);
  const hitsLower = lower.pages.map((p) => p.queryHits);
  assert.equal(hitsLower[0], 2, '第 1 页 "Revenue"/"revenue" 命中共 2 次（大小写不敏感）');
  assert.equal(hitsLower[1], 0, '第 2 页不应命中 revenue');
  assert.equal(hitsLower[2], 0, '第 3 页不应命中 revenue');
  assert.equal(lower.summary.queryMatchedPages, 1);

  // 大写查询应与小写查询结果完全一致（大小写不敏感）
  const resUpper = await runCli(['profile', pdfPath, '--query', 'REVENUE']);
  const upper = resUpper.json;
  assert.deepEqual(upper.pages.map((p) => p.queryHits), hitsLower);

  // 多词 + 大小写混合：仅第 2 页命中 "Q4 2026"
  const resPhrase = await runCli(['profile', pdfPath, '--query', 'q4 2026']);
  assert.equal(resPhrase.exitCode, 0);
  const phrase = resPhrase.json;
  assert.ok(phrase.ok);
  assert.deepEqual(phrase.pages.map((p) => p.queryHits), [0, 1, 0]);
  assert.equal(phrase.summary.queryMatchedPages, 1);
});

test('profile --pages: 区间语法 1-2 / 1,3 / 3', async () => {
  const range = await runCli(['profile', pdfPath, '--pages', '1-2']);
  assert.equal(range.exitCode, 0, range.stderr);
  assert.equal(range.json.ok, true);
  assert.equal(range.json.totalPages, 3);
  assert.equal(range.json.scannedPages, 2);
  assert.deepEqual(range.json.pages.map((p) => p.kind), ['text', 'mixed']);

  const single = await runCli(['profile', pdfPath, '--pages', '3']);
  assert.equal(single.exitCode, 0, single.stderr);
  assert.equal(single.json.scannedPages, 1);
  assert.deepEqual(single.json.pages.map((p) => p.page), [3]);
  assert.equal(single.json.pages[0].kind, 'image');

  const list = await runCli(['profile', pdfPath, '--pages', '1,3']);
  assert.equal(list.exitCode, 0, list.stderr);
  assert.deepEqual(list.json.pages.map((p) => p.page), [1, 3]);
  assert.deepEqual(list.json.pages.map((p) => p.kind), ['text', 'image']);
});

/* -------------------------------------------------------------------------- */
/* render                                                                      */
/* -------------------------------------------------------------------------- */

test('render: 第 2 页 @150dpi 生成合法高清 PNG', async () => {
  const outDir = path.join(tmpRoot, 'render-p2');
  const res = await runCli(['render', pdfPath, '--pages', '2', '--out-dir', outDir, '--dpi', '150']);
  assert.equal(res.exitCode, 0, `render 应成功，stdout: ${res.stdout}\nstderr: ${res.stderr}`);
  const payload = res.json;
  assert.ok(payload && payload.ok === true);
  assert.equal(res.stdout.trim().split(/\r?\n/).length, 1, '应只输出一行紧凑 JSON');
  assert.equal(payload.totalPages, 3);
  assert.equal(payload.dpi, 150);
  assert.equal(payload.crop, null, '未传 --crop 时 crop 应为 null');
  assert.equal(payload.rendered.length, 1);

  const item = payload.rendered[0];
  assert.equal(item.page, 2);
  assert.equal(path.basename(item.outPath), 'page-002.png');
  assert.equal(path.resolve(item.outPath), path.resolve(outDir, 'page-002.png'));
  assert.equal(item.kind, 'mixed');
  assert.ok(item.textChars >= 30);
  assert.ok(item.imageCount >= 1);
  assert.ok(item.vectorDrawings >= 15);

  // 595x842 pt @150dpi ≈ 1240x1754 px（允许 pixmap 取整 1px 误差）
  const expW = (595 * 150) / 72;
  const expH = (842 * 150) / 72;
  assert.ok(Math.abs(item.widthPx - expW) <= 2, `widthPx ${item.widthPx} 应接近 ${expW}`);
  assert.ok(Math.abs(item.heightPx - expH) <= 2, `heightPx ${item.heightPx} 应接近 ${expH}`);
  assert.ok(item.bytes > 1000, `PNG 字节数应明显 > 1000，实际 ${item.bytes}`);
  assertPngFile(item.outPath, item.bytes);
  assert.equal(path.resolve(payload.outDir), path.resolve(outDir));
});

test('render --crop 0,0,0.5,0.5: 归一化裁剪输出半幅 PNG 并记录裁剪模式', async () => {
  const fullDir = path.join(tmpRoot, 'crop-full');
  const cropDir = path.join(tmpRoot, 'crop-half');
  const full = await runCli(['render', pdfPath, '--pages', '2', '--out-dir', fullDir, '--dpi', '150']);
  assert.equal(full.exitCode, 0, full.stderr);
  const fullItem = full.json.rendered[0];

  const cropped = await runCli([
    'render', pdfPath, '--pages', '2', '--out-dir', cropDir, '--dpi', '150', '--crop', '0,0,0.5,0.5',
  ]);
  assert.equal(cropped.exitCode, 0, `crop render 应成功，stdout: ${cropped.stdout}\nstderr: ${cropped.stderr}`);
  const payload = cropped.json;
  assert.ok(payload && payload.ok === true);
  assert.ok(payload.crop, '应返回 crop 元信息');
  assert.equal(payload.crop.mode, 'normalized');
  assert.deepEqual(payload.crop.input, [0, 0, 0.5, 0.5]);
  assert.deepEqual(payload.crop.rectPt, [0, 0, 297.5, 421]);

  const item = payload.rendered[0];
  assert.equal(item.page, 2);
  assert.equal(path.basename(item.outPath), 'page-002.png');
  assert.ok(Math.abs(item.widthPx - fullItem.widthPx / 2) <= 2, `裁剪宽度 ${item.widthPx} 应约为全幅 ${fullItem.widthPx} 的一半`);
  assert.ok(Math.abs(item.heightPx - fullItem.heightPx / 2) <= 2, `裁剪高度 ${item.heightPx} 应约为全幅 ${fullItem.heightPx} 的一半`);
  assertPngFile(item.outPath, item.bytes);
});

test('render --max-pages: 超出安全上限时拦截并返回结构化错误 JSON', async () => {
  const outDir = path.join(tmpRoot, 'render-over-cap');
  const res = await runCli([
    'render', pdfPath, '--pages', '1-3', '--out-dir', outDir, '--max-pages', '2',
  ]);
  assert.notEqual(res.exitCode, 0, '超上限应以非 0 退出码结束');
  assert.ok(res.json, `应输出结构化 JSON，stdout: ${res.stdout}\nstderr: ${res.stderr}`);
  assert.equal(res.json.ok, false);
  assert.equal(res.json.error, 'MAX_PAGES_EXCEEDED');
  assert.equal(res.json.requestedPages, 3);
  assert.equal(res.json.maxPages, 2);
  assert.equal(res.json.hardMaxPages, 20);
  assert.equal(res.json.totalPages, 3);
  assert.match(res.json.message, /安全上限/);
  assert.ok(!fs.existsSync(outDir) || fs.readdirSync(outDir).length === 0, '被拦截时不应写出任何 PNG');
});

/* -------------------------------------------------------------------------- */
/* 可导入 API                                                                  */
/* -------------------------------------------------------------------------- */

test('API: profilePdf / renderPdf 直接调用返回一致结构', async () => {
  const profile = await profilePdf(pdfPath, { pages: '1-3', query: 'revenue' });
  assert.equal(profile.ok, true);
  assert.deepEqual(profile.pages.map((p) => p.kind), ['text', 'mixed', 'image']);
  assert.deepEqual(profile.pages.map((p) => p.queryHits), [2, 0, 0]);

  const outDir = path.join(tmpRoot, 'api-render');
  const rendered = await renderPdf(pdfPath, { pages: '3', outDir, dpi: 96 });
  assert.equal(rendered.ok, true);
  assert.equal(rendered.rendered.length, 1);
  assert.equal(rendered.rendered[0].page, 3);
  assert.equal(path.basename(rendered.rendered[0].outPath), 'page-003.png');
  assert.equal(rendered.rendered[0].kind, 'image');
  assertPngFile(rendered.rendered[0].outPath, rendered.rendered[0].bytes);

  // 缺参 / 非法参数的 API 层结构化错误（不抛异常）
  const missing = await renderPdf(pdfPath, { pages: '1' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error, 'MISSING_OUT_DIR');
});
