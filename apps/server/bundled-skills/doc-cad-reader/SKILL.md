---
name: doc-cad-reader
description: "当需要读取 .dwg/.dxf CAD 图纸、.pdf 文档、.docx/.xlsx/.pptx Office 文档，或大体积文本、CSV、JSON、日志等非代码与混合工程文档时使用：先摘要再按页、工作表、行区间、图层、关键词或 bbox 做渐进式切片读取，避免把整份文件灌入上下文"
scope: all
---

# 文档与 CAD 图纸渐进切片读取

面向 Commander 与 Operator：处理非代码或混合工程文档时，先用结构化摘要建立地图，再按需精准切片。Office、PDF、CAD 均有零依赖或纯 Node 脚本，命令行统一输出 JSON，便于按字段继续定位。

## 脚本位置

优先使用环境变量 `SUPER_AGENT_BUNDLED_SKILLS_DIR`（指向 `bundled-skills` 根目录）：

- Bash：`SCRIPTS="$SUPER_AGENT_BUNDLED_SKILLS_DIR/doc-cad-reader/scripts"`
- PowerShell：`$Scripts = "$env:SUPER_AGENT_BUNDLED_SKILLS_DIR/doc-cad-reader/scripts"`

若未设置该变量，使用 `read_skill` 返回的技能目录同级 `scripts/`；开发态即 `apps/server/bundled-skills/doc-cad-reader/scripts/`。下文用 `$SCRIPTS` 代指该路径。

## 核心阅读纪律

整份大文件、整本 Excel/PDF 或原始二进制/整张 DXF 直接打印到上下文，会迅速耗尽上下文并淹没关键锚点。除非用户明确要求全文，否则遵循「摘要 → 切片 → 定位」：

1. 先跑 `summary` 看结构、页数、工作表、幻灯片数、图层、包围盒与行数。
2. 再按页码、工作表 + 行区间、幻灯片区间、文本行区间、图层/关键词/bbox 做精准切片。
3. 用 `search`、`text`、`query` 返回的页码、行号、单元格、图层与 bbox 作为锚点继续追读；根据 `truncated`、`hasMore`、`nextPages` 或返回范围决定下一刀，避免盲目放大 `--max-chars`。
4. 只在需要视觉/图纸核验时渲染 SVG，再按需转截图或直接读取结构化实体。
5. 结论中写明依据的页码、行号、工作表、图层或 bbox，方便复核。

脚本输出 JSON 并返回退出码；先看 `error`、`warning`、`engine`、`scannedLikely` 等字段，再消费内容。`inspect-office.mjs` 与 `inspect-pdf.mjs` 将结构化错误写到 stderr；`inspect-dwg.mjs` 的错误也以 JSON 输出并在存在 `error` 字段时返回非 0 退出码。

## 1. Office 与大文本：`inspect-office.mjs`

支持 `.docx`、`.xlsx`、`.pptx`、`.csv`、`.tsv`、`.txt`、`.md`、`.json`、`.log`，纯 Node 内置模块实现。默认单次 `--max-chars` 为 12000。

```bash
# 先看摘要：段落/表格/标题大纲、工作表列表、幻灯片数或文本行数
node "$SCRIPTS/inspect-office.mjs" summary ./report.docx
node "$SCRIPTS/inspect-office.mjs" summary ./data.xlsx
node "$SCRIPTS/inspect-office.mjs" summary ./deck.pptx
node "$SCRIPTS/inspect-office.mjs" summary ./server.log

# DOCX 段落与表格切片（1-based 闭区间；默认段落 1-40）
node "$SCRIPTS/inspect-office.mjs" read ./report.docx --paragraphs 20-60 --max-chars 8000
node "$SCRIPTS/inspect-office.mjs" read ./report.docx --tables 1-2

# XLSX 按工作表名或 1-based 序号选表，再按 Excel 行号切片（默认 1-20 行、md 输出）
node "$SCRIPTS/inspect-office.mjs" read ./data.xlsx --sheet 销售 --rows 1-30 --format json

# PPTX 幻灯片切片（默认 1-5）
node "$SCRIPTS/inspect-office.mjs" read ./deck.pptx --slides 3-5

# 大文本 / CSV / JSON / 日志按行切片（默认 1-50）
node "$SCRIPTS/inspect-office.mjs" read ./server.log --lines 1000-1050 --max-chars 8000

# 全文关键词定位，返回段落/单元格/幻灯片/行号锚点
node "$SCRIPTS/inspect-office.mjs" search ./report.docx --query 验收 --ignore-case --limit 10
```

参数速查：`read` 支持 `--paragraphs`、`--tables`（DOCX）、`--sheet`、`--rows`、`--format md|json`（XLSX）、`--slides`（PPTX）、`--lines`（文本/CSV）、`--max-chars`；`search` 支持 `--query`、`--limit`（默认 20）、`--ignore-case`。区间支持 `1-40`、`7`、`5-`、`-20`。XLSX 的 `--format json` 在 `--max-chars` 截断时仍保持合法 JSON。

文本类文件（`.csv`/`.tsv`/`.txt`/`.md`/`.json`/`.log`）的编码自动检测：先看 BOM（UTF-8/UTF-16LE/UTF-16BE）；无 BOM 时用 `TextDecoder('utf-8', { fatal: true })` 严格探测，遇非法字节自动降级 `TextDecoder('gb18030')`（兼容 GBK/GB2312），若仍失败则按 UTF-8 容错解码并标记 `unknown`。`summary`/`read`/`search` 的输出均带 `encoding`（`utf-8`、`utf-8-bom`、`utf-16le`、`utf-16be`、`gb18030`、`binary`、`unknown`）与 `encodingHint`，据此判断中文是否可能乱码。注意 Node 的 `readline`/`ReadStream.setEncoding` 不支持 `gb18030`，脚本统一用 `TextDecoder` 流式解码。

## 2. PDF：`inspect-pdf.mjs`

纯 Node 实现，优先动态加载 `pdfjs-dist` 获取真实排版与大纲；未安装时自动降级到内置解析引擎，`engine` 标记为 `builtin-fallback` 并在 `warning` 说明限制。默认 `--max-chars` 为 12000，`search` 默认 `--limit 30`、`--context 80`。

```bash
# 先看页数、元数据、大纲、前页预览与扫描件启发式
node "$SCRIPTS/inspect-pdf.mjs" summary ./manual.pdf

# 按页读取正文：支持 1 / 1-5 / 1,3,5-8 / 5-（默认 1-）
node "$SCRIPTS/inspect-pdf.mjs" read ./manual.pdf --pages 3-8 --max-chars 8000
node "$SCRIPTS/inspect-pdf.mjs" read ./manual.pdf --pages 1,3,5-8

# 关键词或正则定位，返回 page + index + snippet 锚点
node "$SCRIPTS/inspect-pdf.mjs" search ./manual.pdf --query 验收 --ignore-case --limit 10 --context 80
node "$SCRIPTS/inspect-pdf.mjs" search ./manual.pdf --query "第[0-9]+章" --regex --pages 1-20
```

重点字段：`read` 被 `--max-chars` 截断时返回 `truncated: true` 与 `nextPages`，应沿 `nextPages` 继续；`summary.scannedLikely` 为真表示前几页几乎无可提取文本，通常是扫描版 PDF，需先转图走 OCR，内置解析器无法凭空恢复图片文字。

## 3. CAD 图纸：`inspect-dwg.mjs`

支持 `.dxf` 与 `.dwg`。DXF 走纯 Node 内置解析器（`engine: "dxf-native"`）；DWG 先做头部预检，再按以下顺序加载：

0. **头部魔数预检（零成本，先于任何解码器）**：读取前 6 字节明文 `AC10xx`（AC1004/AC1006/AC1009/AC1012/AC1014/AC1015/AC1018/AC1021/AC1024/AC1027/AC1032）并解析为可读版本名 `acadVersionName`。若头部不是合法魔数（0 字节、截断、伪装成 `.dwg` 的文本 DXF 等），直接返回 `DWG_INVALID_HEADER`（含 `rawMagic`、`bytes`、`looksLikeDxfText`、`expectedMagic`、`howToFix`），**不调用** WASM/ODA，避免损坏文件打崩解码器。
1. 可选 WASM 解码器 `@mlightcad/libredwg-web`（`engine: "libredwg-wasm"`）。
2. 若 WASM 缺失或版本不兼容，自动降级 `ODAFileConverter`（依次检查环境变量 `ODA_FILE_CONVERTER`、`PATH` 和常见安装位置，`engine: "oda-dxf"`）。
3. 两者都不可用时返回 `DWG_BACKEND_UNAVAILABLE`，并在 `attempts` 与 `howToFix` 中说明缺失依赖；不要猜测图纸内容，应如实报告并建议安装 `@mlightcad/libredwg-web`、配置 `ODA_FILE_CONVERTER`，或用 CAD 软件另存为 ASCII DXF 后重试。

```bash
# 先看图纸概览：版本、单位、bbox、图层/块统计与实体计数
node "$SCRIPTS/inspect-dwg.mjs" summary ./plan.dwg
node "$SCRIPTS/inspect-dwg.mjs" summary ./plan.dxf

# 提取并筛选文字（TEXT/MTEXT/ATTRIB/DIMENSION），支持分页与精确图层/块过滤
node "$SCRIPTS/inspect-dwg.mjs" text ./plan.dxf --layer TEXT --query 标高 --offset 0 --limit 100

# 按图层、块名、实体类型或 bbox 查询几何与实体
node "$SCRIPTS/inspect-dwg.mjs" query ./plan.dxf --layer WALL --type LINE --bbox 0,0,1000,600 --limit 100
node "$SCRIPTS/inspect-dwg.mjs" query ./plan.dxf --block 图签A --limit 50

# 渲染轻量只读 SVG（自动 viewBox + Y 轴翻转），用于视觉核验
node "$SCRIPTS/inspect-dwg.mjs" render ./plan.dwg --out ./plan.svg --layer WALL --bbox 0,0,1000,600 --width 1200 --height 800

# 只读环境（不能落盘）下核验渲染：仅在内存组装 SVG，返回 bytes/viewBox/elementCount
node "$SCRIPTS/inspect-dwg.mjs" render ./plan.dwg --dry-run --layer WALL
```

参数速查：`summary` 无额外参数（返回 `acadVersion`、`acadVersionName`、`units`、`bbox`、图层/块统计与 `counts`）；`text` 支持 `--layer`、`--block`、`--query`（子串、大小写不敏感）、`--offset`、`--limit`（默认 100）；`query` 支持 `--layer`、`--bbox x1,y1,x2,y2`、`--block`、`--type`、`--limit`（默认 100；同样读取 `--offset` 做分页）；`render` 支持 `--out <path.svg>`（写盘时必填）或 `--dry-run`（不落盘，返回 `{ dryRun: true, bytes, viewBox, elementCount }`），并支持 `--layer`、`--bbox`、`--width`（默认 1200）、`--height`（默认 800）。`--layer` 与 `--block` 是大小写不敏感的精确匹配；`--bbox` 命中与查询框相交的实体。

`text` 的 ATTRIB 合并：施工图图签属性常被拆成多条独立 ATTRIB（如 `MT` 与 `12`），单独搜 `MT-12` 会漏。带 `--query` 时，脚本会把「同块归属 + 同图层 + 相邻」的 ATTRIB 合并成 `MT-12`（另带空格/无分隔备选）参与匹配，仅在成员属性均未单独命中时才补入结果，并以 `source: "merged-attrib"` 与 `mergedTexts` 标记，原始单条属性不会被替换。

## 4. 交付与替代路径

- 读取大文件时优先输出切片结论与锚点，不搬运整段原文；确需原文时只引用命中的小块。
- PDF 降级或扫描件、DWG 缺少解码后端、加密或损坏文件，都要报告脚本返回的 `engine`/`error`/`warning`，让用户知道结论的边界。
- `render` 只写用户指定的 SVG 输出路径（`--dry-run` 完全不写盘）；临时产物放在工作区或临时目录，核验后按需清理。
- 文本/CSV 出现乱码或 `encoding: "gb18030"`/`"unknown"` 时，以返回的 `encoding` 与 `encodingHint` 为准如实说明，不要凭猜测转述内容。
