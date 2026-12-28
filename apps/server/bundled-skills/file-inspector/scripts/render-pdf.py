#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
file-inspector / Wave 1B —— 图文混排 PDF 页级图文画像 + 高清 PNG 渲染（PyMuPDF 后端）

由 `uv run --with pymupdf render-pdf.py ...` 隔离运行（或系统 Python 已安装 pymupdf），
只依赖 PyMuPDF（`import fitz`）+ Python 标准库。输出永远是一行紧凑 JSON：

  profile <file.pdf> [--pages 1-50] [--query 关键词]
      逐页统计文字量 / 图片数 / 矢量绘图数，判定页类型（text / mixed / image / empty），
      可选大小写不敏感关键词命中计数，用于决定「哪些页需要看图」。

  render <file.pdf> --pages <range> --out-dir <dir> [--dpi 180]
         [--crop x0,y0,x1,y1] [--max-pages 8]
      按指定 DPI 把页面渲染为 page-NNN.png；单次渲染页数受 --max-pages 硬约束
      （默认 8，绝对硬上限 20），防止误将整本几百页 PDF 一次性渲染撑爆磁盘/上下文。
      --crop 支持归一化比例（4 个数都在 [0,1] 内 → 相对页面宽高）或 PDF point 坐标。

成功输出 { ok: true, ... } 且退出码 0；业务错误输出 { ok: false, error: <CODE>,
message: ..., ... } 且退出码 1。缺 pymupdf 时直接向 stderr 报错并以退出码 3 结束，
由上层 render-pdf.mjs 统一包装为 PYTHON_PDF_RENDER_UNAVAILABLE + howToFix。
"""

import json
import math
import os
import sys

try:
    sys.stdout.reconfigure(encoding='utf-8')
    sys.stderr.reconfigure(encoding='utf-8')
except Exception:  # pragma: no cover - 老版本/非标准流降级
    pass

try:
    import fitz  # PyMuPDF
except ImportError as exc:
    sys.stderr.write(
        "No module named 'fitz' (pymupdf): %s\n"
        "Install with: pip install pymupdf, or run via: uv run --with pymupdf python render-pdf.py ...\n"
        % exc
    )
    sys.exit(3)

DEFAULT_DPI = 180
MIN_DPI = 18
MAX_DPI = 1200
DEFAULT_MAX_PAGES = 8
HARD_MAX_PAGES = 20
PREVIEW_CHARS = 80
TEXT_MIN_CHARS = 30
VECTOR_DENSE_THRESHOLD = 15

HELP_TEXT = """Usage:
  render-pdf.py profile <file.pdf> [--pages 1-50] [--query KEYWORD]
  render-pdf.py render  <file.pdf> --pages <range> --out-dir <dir>
                        [--dpi 180] [--crop x0,y0,x1,y1] [--max-pages 8]

Page ranges are 1-based: "1", "1-5", "1,3,5-8", "5-".
--crop: if all 4 values are within [0,1] they are treated as normalized page
        ratios; otherwise they are PDF point coordinates (clamped to page box).
"""


class CliError(Exception):
    def __init__(self, code, message, **extra):
        super().__init__(message)
        self.code = code
        self.message = message
        self.extra = extra


class HelpRequested(Exception):
    pass


def emit(payload, exit_code):
    """输出一行紧凑 JSON 到 stdout，返回退出码。"""
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, separators=(',', ':')) + '\n')
    sys.stdout.flush()
    return exit_code


# --------------------------------------------------------------------------- #
# 参数解析                                                                     #
# --------------------------------------------------------------------------- #

def parse_cli(argv):
    if not argv or argv[0] in ('-h', '--help', 'help'):
        raise HelpRequested()
    command = argv[0]
    if command not in ('profile', 'render'):
        raise CliError('UNKNOWN_COMMAND', '未知命令 "%s"，可用命令：profile / render' % command)

    positional = []
    flags = {}
    i = 1
    while i < len(argv):
        arg = argv[i]
        if arg in ('-h', '--help'):
            raise HelpRequested()
        if arg.startswith('--'):
            if '=' in arg:
                key, value = arg[2:].split('=', 1)
            else:
                key = arg[2:]
                if i + 1 >= len(argv):
                    raise CliError('BAD_ARGS', '选项 --%s 缺少参数值' % key)
                i += 1
                value = argv[i]
            if not key:
                raise CliError('BAD_ARGS', '无效选项 "%s"' % arg)
            flags[key] = value
        elif arg.startswith('-') and len(arg) > 1:
            raise CliError('BAD_ARGS', '未知选项 "%s"' % arg)
        else:
            positional.append(arg)
        i += 1

    if len(positional) == 0:
        raise CliError('MISSING_FILE', '命令 %s 需要指定 PDF 文件路径' % command)
    if len(positional) > 1:
        raise CliError('BAD_ARGS', '命令 %s 只接受一个文件路径，多余参数: %s' % (command, positional[1:]))
    return command, positional[0], flags


def ensure_known_flags(flags, allowed, command):
    unknown = [k for k in flags.keys() if k not in allowed]
    if unknown:
        raise CliError(
            'BAD_ARGS',
            '命令 %s 不支持选项: %s（允许: %s）'
            % (command, ', '.join('--' + k for k in unknown), ', '.join('--' + k for k in sorted(allowed))),
        )


def parse_int_flag(raw, flag_name, default):
    if raw is None or str(raw).strip() == '':
        return default
    try:
        value = int(str(raw).strip())
    except ValueError:
        raise CliError('INVALID_ARGS', '--%s 需要整数，收到 "%s"' % (flag_name, raw))
    return value


def parse_page_ranges(spec, total_pages):
    """解析 1-based 页范围（"1" / "1-5" / "1,3,5-8" / "5-"），返回去重升序页号列表。"""
    if spec is None or str(spec).strip() == '':
        return list(range(1, total_pages + 1))
    pages = set()
    for raw_part in str(spec).split(','):
        part = raw_part.strip()
        if not part:
            continue
        try:
            if '-' in part:
                left, right = part.split('-', 1)
                left = left.strip()
                right = right.strip()
                start = int(left) if left else 1
                end = int(right) if right else total_pages
                if start < 1 or end < 1:
                    raise CliError('INVALID_PAGES', '页号需从 1 开始，收到 "%s"' % part)
                if start > end:
                    raise CliError('INVALID_PAGES', '页范围起点大于终点: "%s"' % part)
                for page_no in range(start, min(end, total_pages) + 1):
                    pages.add(page_no)
            else:
                page_no = int(part)
                if page_no < 1:
                    raise CliError('INVALID_PAGES', '页号需从 1 开始，收到 "%s"' % part)
                if page_no <= total_pages:
                    pages.add(page_no)
        except ValueError:
            raise CliError('INVALID_PAGES', '无法解析页范围 "%s"' % part)
    if not pages:
        raise CliError(
            'INVALID_PAGES',
            '页范围 "%s" 未命中任何有效页（文档共 %d 页）' % (spec, total_pages),
        )
    return sorted(pages)


# --------------------------------------------------------------------------- #
# PDF 打开与页画像                                                              #
# --------------------------------------------------------------------------- #

def open_pdf(file_path):
    if not os.path.exists(file_path):
        raise CliError('FILE_NOT_FOUND', '文件不存在: %s' % file_path)
    if not os.path.isfile(file_path):
        raise CliError('NOT_A_FILE', '目标不是普通文件: %s' % file_path)
    if os.path.getsize(file_path) == 0:
        raise CliError('EMPTY_FILE', 'PDF 文件为空（0 字节）: %s' % file_path)
    try:
        doc = fitz.open(file_path)
    except Exception as exc:
        raise CliError('INVALID_PDF', '无法打开 PDF: %s' % exc)
    if not doc.is_pdf:
        doc.close()
        raise CliError('INVALID_PDF', '文件不是有效的 PDF: %s' % file_path)
    if getattr(doc, 'needs_pass', False):
        doc.close()
        raise CliError('ENCRYPTED_PDF', 'PDF 已加密，需要密码才能读取/渲染')
    if doc.page_count == 0:
        doc.close()
        raise CliError('EMPTY_PDF', 'PDF 不含任何页面')
    return doc


def classify_page(text_chars, image_count, vector_drawings):
    """按「文字量 + 图像/矢量密度」对页面做启发式分类。

    - empty: 无字、无图、无显著矢量绘图
    - image: 文字极少（< 30 字符）但有图片或大量矢量绘图（扫描件/图表页）
    - mixed: 有足量文字（>= 30 字符）且含图片或大量矢量绘图（图文混排）
    - text:  其余有文字页
    """
    has_graphic = image_count > 0 or vector_drawings >= VECTOR_DENSE_THRESHOLD
    if text_chars == 0 and not has_graphic:
        return 'empty'
    if text_chars < TEXT_MIN_CHARS and has_graphic:
        return 'image'
    if text_chars >= TEXT_MIN_CHARS and has_graphic:
        return 'mixed'
    if text_chars == 0:
        return 'empty'
    return 'text'


def build_page_stats(page, page_no, query_cf=None):
    rect = page.rect
    text = page.get_text('text') or ''
    flat = ' '.join(text.split())
    text_chars = len(flat)
    try:
        image_count = len(page.get_images(full=True))
    except Exception:
        image_count = 0
    try:
        vector_drawings = len(page.get_drawings())
    except Exception:
        vector_drawings = 0
    kind = classify_page(text_chars, image_count, vector_drawings)
    query_hits = flat.casefold().count(query_cf) if query_cf else 0
    return {
        'page': page_no,
        'widthPt': round(float(rect.width), 2),
        'heightPt': round(float(rect.height), 2),
        'textChars': text_chars,
        'imageCount': image_count,
        'vectorDrawings': vector_drawings,
        'kind': kind,
        'queryHits': query_hits,
        'preview': flat[:PREVIEW_CHARS],
    }


# --------------------------------------------------------------------------- #
# 子命令：profile                                                              #
# --------------------------------------------------------------------------- #

def cmd_profile(file_path, flags):
    ensure_known_flags(flags, {'pages', 'query'}, 'profile')
    query_raw = flags.get('query')
    query_cf = None
    if query_raw is not None:
        normalized_query = ' '.join(str(query_raw).split())
        if normalized_query:
            query_cf = normalized_query.casefold()

    doc = open_pdf(file_path)
    try:
        total_pages = doc.page_count
        pages = parse_page_ranges(flags.get('pages'), total_pages)
        page_stats = []
        summary = {
            'textPages': 0,
            'mixedPages': 0,
            'imagePages': 0,
            'emptyPages': 0,
            'queryMatchedPages': 0,
        }
        for page_no in pages:
            stats = build_page_stats(doc[page_no - 1], page_no, query_cf)
            page_stats.append(stats)
            summary[stats['kind'] + 'Pages'] += 1
            if stats['queryHits'] > 0:
                summary['queryMatchedPages'] += 1
        return {
            'ok': True,
            'filePath': os.path.abspath(file_path),
            'totalPages': total_pages,
            'scannedPages': len(page_stats),
            'summary': summary,
            'pages': page_stats,
        }
    finally:
        doc.close()


# --------------------------------------------------------------------------- #
# 子命令：render                                                               #
# --------------------------------------------------------------------------- #

def parse_crop_values(spec):
    parts = [p.strip() for p in str(spec).split(',')]
    if len(parts) != 4:
        raise CliError('INVALID_CROP', '--crop 需要 4 个数值 x0,y0,x1,y1，收到 "%s"' % spec)
    values = []
    for part in parts:
        try:
            value = float(part)
        except ValueError:
            raise CliError('INVALID_CROP', '--crop 含非数值项 "%s"' % part)
        if not math.isfinite(value):
            raise CliError('INVALID_CROP', '--crop 含非法数值 "%s"' % part)
        values.append(value)
    x0, y0, x1, y1 = values
    if x1 <= x0 or y1 <= y0:
        raise CliError('INVALID_CROP', '--crop 需满足 x1 > x0 且 y1 > y0，收到 "%s"' % spec)
    if all(0.0 <= v <= 1.0 for v in values):
        return 'normalized', values
    return 'points', values


def crop_rect_for_page(values, mode, width_pt, height_pt):
    x0, y0, x1, y1 = values
    if mode == 'normalized':
        rect = [x0 * width_pt, y0 * height_pt, x1 * width_pt, y1 * height_pt]
    else:
        rect = [
            max(0.0, min(x0, width_pt)),
            max(0.0, min(y0, height_pt)),
            max(0.0, min(x1, width_pt)),
            max(0.0, min(y1, height_pt)),
        ]
    if rect[2] - rect[0] < 0.5 or rect[3] - rect[1] < 0.5:
        raise CliError(
            'INVALID_CROP',
            '裁剪区域无效或超出页面范围: %s（页面 %.2fx%.2f pt）' % (values, width_pt, height_pt),
        )
    return rect


def cmd_render(file_path, flags):
    ensure_known_flags(flags, {'pages', 'out-dir', 'dpi', 'crop', 'max-pages'}, 'render')
    pages_spec = flags.get('pages')
    out_dir = flags.get('out-dir')
    if pages_spec is None or str(pages_spec).strip() == '':
        raise CliError('MISSING_PAGES', 'render 需要 --pages <range>，例如 --pages 2 或 --pages 1-3')
    if out_dir is None or str(out_dir).strip() == '':
        raise CliError('MISSING_OUT_DIR', 'render 需要 --out-dir <dir>')

    dpi = parse_int_flag(flags.get('dpi'), 'dpi', DEFAULT_DPI)
    if dpi < MIN_DPI or dpi > MAX_DPI:
        raise CliError('INVALID_DPI', '--dpi 需在 %d..%d 之间，收到 %d' % (MIN_DPI, MAX_DPI, dpi))
    max_pages = parse_int_flag(flags.get('max-pages'), 'max-pages', DEFAULT_MAX_PAGES)
    if max_pages < 1:
        raise CliError('INVALID_MAX_PAGES', '--max-pages 需要 >= 1 的整数，收到 %d' % max_pages)
    effective_max = min(max_pages, HARD_MAX_PAGES)

    crop_mode = None
    crop_values = None
    crop_spec = flags.get('crop')
    if crop_spec is not None and str(crop_spec).strip() != '':
        crop_mode, crop_values = parse_crop_values(crop_spec)

    doc = open_pdf(file_path)
    try:
        total_pages = doc.page_count
        pages = parse_page_ranges(pages_spec, total_pages)
        if len(pages) > effective_max:
            raise CliError(
                'MAX_PAGES_EXCEEDED',
                '本次请求渲染 %d 页，超过安全上限 %d 页（默认 %d，硬上限 %d）；请缩小 --pages 范围或分批渲染。'
                % (len(pages), effective_max, DEFAULT_MAX_PAGES, HARD_MAX_PAGES),
                requestedPages=len(pages),
                maxPages=effective_max,
                hardMaxPages=HARD_MAX_PAGES,
                defaultMaxPages=DEFAULT_MAX_PAGES,
                totalPages=total_pages,
                hint='拆分 --pages 范围后分批调用，或使用 profile 先定位真正需要看图的页面。',
            )

        # 渲染前先按首页尺寸校验 crop，避免写了一部分文件才失败。
        crop_info = None
        if crop_values is not None:
            first_page_rect = doc[pages[0] - 1].rect
            first_rect = crop_rect_for_page(
                crop_values, crop_mode, float(first_page_rect.width), float(first_page_rect.height)
            )
            crop_info = {
                'mode': crop_mode,
                'unit': 'normalized (0..1 ratio of page width/height)' if crop_mode == 'normalized' else 'pdf-points',
                'input': crop_values,
                'rectPt': [round(v, 2) for v in first_rect],
            }

        resolved_out_dir = os.path.abspath(str(out_dir))
        try:
            os.makedirs(resolved_out_dir, exist_ok=True)
        except OSError as exc:
            raise CliError('OUT_DIR_UNWRITABLE', '无法创建输出目录 %s: %s' % (resolved_out_dir, exc))

        rendered = []
        for page_no in pages:
            page = doc[page_no - 1]
            width_pt = float(page.rect.width)
            height_pt = float(page.rect.height)
            clip_rect = None
            if crop_values is not None:
                clip_rect = fitz.Rect(*crop_rect_for_page(crop_values, crop_mode, width_pt, height_pt))
            pix = page.get_pixmap(dpi=dpi, clip=clip_rect, alpha=False)
            out_path = os.path.join(resolved_out_dir, 'page-%03d.png' % page_no)
            try:
                pix.save(out_path)
            except Exception as exc:
                raise CliError('RENDER_FAILED', '渲染第 %d 页失败: %s' % (page_no, exc), page=page_no)
            stats = build_page_stats(page, page_no)
            rendered.append({
                'page': page_no,
                'outPath': os.path.abspath(out_path),
                'widthPx': int(pix.width),
                'heightPx': int(pix.height),
                'bytes': os.path.getsize(out_path),
                'kind': stats['kind'],
                'textChars': stats['textChars'],
                'imageCount': stats['imageCount'],
                'vectorDrawings': stats['vectorDrawings'],
            })
        return {
            'ok': True,
            'filePath': os.path.abspath(file_path),
            'totalPages': total_pages,
            'dpi': dpi,
            'outDir': resolved_out_dir,
            'crop': crop_info,
            'rendered': rendered,
        }
    finally:
        doc.close()


# --------------------------------------------------------------------------- #
# 入口                                                                         #
# --------------------------------------------------------------------------- #

def main(argv):
    try:
        command, file_path, flags = parse_cli(argv)
        if command == 'profile':
            payload = cmd_profile(file_path, flags)
        else:
            payload = cmd_render(file_path, flags)
        return emit(payload, 0)
    except HelpRequested:
        sys.stdout.write(HELP_TEXT)
        sys.stdout.flush()
        return 0
    except CliError as err:
        payload = {'ok': False, 'error': err.code, 'message': err.message}
        payload.update(err.extra)
        return emit(payload, 1)
    except Exception as exc:  # pragma: no cover - 兜底为结构化 JSON
        return emit(
            {'ok': False, 'error': 'INTERNAL_ERROR', 'message': '%s: %s' % (type(exc).__name__, exc)},
            1,
        )


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
