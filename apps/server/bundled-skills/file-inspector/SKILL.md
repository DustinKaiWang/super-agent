---
name: file-inspector
description: "当需要读取、检索、分析或生成非代码与混合工程/办公/多媒体/大体积文件时使用：CAD .dwg/.dxf、.pdf、Office .docx/.xlsx/.pptx、大文本/CSV/JSON/日志，以及复杂表格、图像/几何分析与批量文档生成。先摘要再按页、工作表、行区间、图层、关键词或 bbox 渐进切片，避免撑爆上下文；轻切片/快速摘要走内置 Node，重度分析按需渐进增强 Python"
scope: all
---

# 文件检视与渐进切片读取（file-inspector）

面向 Commander 与 Operator：处理非代码、工程、办公、多媒体或大体积文件时，先用结构化摘要建立地图，再按需精准切片。轻量读取走零依赖纯 Node 脚本，复杂分析按需渐进增强 Python；命令行统一输出 JSON，便于按字段继续定位。

## 脚本位置

优先使用环境变量 `SUPER_AGENT_BUNDLED_SKILLS_DIR`（指向 `bundled-skills` 根目录）：

- Bash：`SCRIPTS="$SUPER_AGENT_BUNDLED_SKILLS_DIR/file-inspector/scripts"`
- PowerShell：`$Scripts = "$env:SUPER_AGENT_BUNDLED_SKILLS_DIR/file-inspector/scripts"`

若未设置该变量，使用 `read_skill` 返回的技能目录同级 `scripts/`；开发态即 `apps/server/bundled-skills/file-inspector/scripts/`。下文用 `$SCRIPTS` 代指该路径。

一次性分析脚本优先用 `$SCRIPTS/sdk.mjs` 统一薄封装（见 C 节），无需重复实现路由与参数拼接。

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

## A. 内置 Node vs Python 渐进增强分工

先评估内置 Node 是否够用，不够再引入 Python，避免为简单读取付出冷启动与装包成本：

| 场景 | 优先方案 | 说明 |
| --- | --- | --- |
| DWG 二进制直读、DXF 解析、图层/块/bbox 查询与轻量 SVG | 内置 Node（`inspect-dwg.mjs`） | 零冷启动、无需装包；DWG 后端缺失时按 `howToFix` 如实报告 |
| 大文本 / CSV / JSON / 日志切片、关键词定位、Office 快速摘要 | 内置 Node（`inspect-office.mjs`） | 默认够用，按行/段落/工作表/幻灯片精准切片 |
| 常规 PDF 文本提取、搜索、大纲与扫描件启发式 | 内置 Node（`inspect-pdf.mjs`） | 动态 `pdfjs-dist` 缺失时自动降级内置引擎 |
| 复杂 PDF 表格/版面还原、扫描件 OCR | Python | 如 `pdfplumber` / `camelot` / `pymupdf` / `pytesseract` |
| 复杂 Excel 公式、透视图与大表统计 | Python | 如 `openpyxl` / `pandas` |
| 深度 DXF 几何运算（交点、缓冲区、拓扑、批量变换） | Python | 如 `ezdxf` + `shapely` |
| 图像裁剪、标注、简单视觉分析 | Python | 如 `Pillow` / `OpenCV` |
| 批量生成 `.xlsx` / `.docx` / `.pptx` 或格式化报告 | Python | 如 `openpyxl` / `python-docx` / `python-pptx` |

Python 优先用 `uv run --with <pkg> script.py` 隔离运行（临时环境、零全局污染）；没有 `uv` 时退而用系统 `python3`（Windows 通常为 `python`）加已装包或 venv。动手前先用 `scripts/sdk.mjs` 的 `probePythonRuntime()` 探测环境，避免反复试错。

## B. 缺 Python/uv 时的按需引导与自动代装（支持国内镜像）

- **未经用户确认，绝不私自安装系统级环境或全局包。**
- 当纯 Node 明显受限时，先交付内置 Node 能提取的基础结果（摘要、切片、锚点），再用一句话说明缺口与收益：“安装轻量 `uv`/Python 可解锁 XXX（如 PDF 表格还原/OCR/复杂 Excel 统计），确认后我可以为你自动安装”。
- **用户确认后由 Agent 代装**：优先安装单文件 `uv`（Linux/macOS 用官方安装脚本，Windows 用 PowerShell 安装脚本），再按需执行 `uv python install <version>` 拉取解释器，不手动折腾系统 Python。
- **国内镜像自动切换**：默认官方源下载超时或过慢时，自动切换国内源，无需再次打断用户：
  - PyPI 包源：`UV_DEFAULT_INDEX=https://pypi.tuna.tsinghua.edu.cn/simple`（清华）或 `https://mirrors.aliyun.com/pypi/simple/`（阿里云）；
  - Python 解释器/安装脚本：设置 `UV_PYTHON_INSTALL_MIRROR` 指向可用的国内 python-build-standalone 镜像，或改用国内源安装脚本/镜像地址；
  - 装完必须运行 `uv --version` / `python3 --version` 验证版本号，确认可用后再继续原任务，并在结论中如实说明新增了哪些工具。

## C. 自由编写一次性分析脚本的 4 条原则

支持两种形态：Node 直接 `import { ... } from '<scriptsDir>/sdk.mjs'`，或 Python 用 `uv run --with <pkg> script.py`。`sdk.mjs` 统一导出 `detectFileCategory`、`summarize`、`read`、`search`、`inspectCad`、`probePythonRuntime`，并透传 `parseDxfBuffer`、`cleanCadText`、`parseAcadVersionMagic`、`inspectDwgHeader`、`parseDocxBuffer`、`parseXlsxBuffer`、`parsePptxBuffer`、`readZipIndex` 等底层解析函数，便于针对非标需求自由组合。

```js
import { summarize, read, search, inspectCad, probePythonRuntime } from '<scriptsDir>/sdk.mjs';

const info = await summarize('/abs/path/report.xlsx');
const rows = await read('/abs/path/report.xlsx', { sheet: '销售', rows: '1-50', format: 'json' });
const hits = await search('/abs/path/report.xlsx', '验收', { ignoreCase: true });
const cad = await inspectCad('/abs/path/plan.dxf', 'summary');
const py = probePythonRuntime();
```

1. **临时脚本放系统临时目录**：Node 用 `os.tmpdir()`，Python 用 `tempfile.gettempdir()`，绝不污染用户项目仓库，用完清理。
2. **只输出紧凑 JSON / 聚合结论**：严禁把整份文件原样 dump 到 stdout 撑爆上下文；大数据集先聚合、分页或只回传锚点与少量样本。
3. **默认只读，绝不原地覆盖**：不修改用户原始文档；确需产出新文件（转换、导出、批量生成）时写到明确指定的输出路径，并在结果中回报路径。
4. **一次探测、先小样本再全量**：先看文件类型/大小/结构与运行环境（`probePythonRuntime()`），用 1 个样本或小切片验证解析逻辑，再跑全量，避免反复试错烧预算。
