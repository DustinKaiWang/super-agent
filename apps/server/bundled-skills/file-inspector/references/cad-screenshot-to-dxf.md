# 截图/光栅图 → 1:1 可编辑 CAD（DXF）参考指南

面向需要将 CAD 截图或干净光栅图复刻为可编辑 DXF 的任务。核心原则：**视觉只负责确认语义（这是什么构件、标注或填充），所有坐标一律来自确定性像素算法测量，严禁看图估算坐标。**

## 1. 适用边界

**适合**：纯色或弱抗锯齿的 CAD 矢量截图、以水平/垂直正交为主的平面图、带清晰尺寸标注（可从标注层反推比例）、背景与实体对比明确的 PNG。

**需预处理或人工标定**：

- 手机拍屏、透视畸变、曲面屏反光：先做透视校正或控制点标定，否则不能保证 1px 精度。
- 高压缩 JPEG、强抗锯齿、阴影/渐变：先聚类颜色或去噪，`segments` 的 `--tol` 需实测调参；仍无法稳定提取时如实说明边界。
- 无尺寸标注的草图、低分辨率缩略图：只能按已知参照物或用户提供的真实尺寸标定；无参照时只能输出“按截图像素比例”的图纸，不能冒充真实 1:1。
- 任意斜线、样条、复杂填充：像素级复刻需额外拟合与抽样，误差会高于正交直线场景。

## 2. 五阶段流水线

### 阶段 1：像素测量（纯 Node 零依赖）

优先调用 `$SCRIPTS/cad-pixel-probe.mjs`（Node 22，跨节点可用，输出紧凑 JSON）：

```bash
# 1) 颜色直方图 + 最近 AutoCAD ACI 索引色提示，先建立颜色→语义地图
node "$SCRIPTS/cad-pixel-probe.mjs" colors ./shot.png --top 20

# 2) 提取指定颜色的水平/垂直游程线段并合并相邻/贴合线段
node "$SCRIPTS/cad-pixel-probe.mjs" segments ./shot.png --rgb 0,255,0 --tol 0 --min-len 20 --merge-gap 60

# 3) 沿行/列探测非背景颜色跳变区间（可重复传参或逗号分隔多探针）
node "$SCRIPTS/cad-pixel-probe.mjs" probe ./shot.png --col 120:0:900 --row 450:0:1200
node "$SCRIPTS/cad-pixel-probe.mjs" probe ./shot.png --col 120:0:900,240:0:900 --row 450:0:1200

# 4) 输出带坐标标尺与图例的局部字符像素图（硬上限 160x120，超出需缩小 bbox）
node "$SCRIPTS/cad-pixel-probe.mjs" pixmap ./shot.png --bbox 80,60,220,160 --bg 0,0,0

# 5) 裁切并按整数倍最近邻放大（可把黑底转白底，便于目视核对）
node "$SCRIPTS/cad-pixel-probe.mjs" crop ./shot.png --bbox 80,60,220,160 --out ./crop.png --scale 4 --white-bg
```

测量纪律：

- `colors` 先确认背景色与构件/标注色；不要凭记忆假定“绿色就是墙线”，用 `crop`/`pixmap` 目视确认语义后再归类图层。
- `segments` 的线段端点为闭区间像素坐标；先用 `--merge-gap 0` 或较小值观察原始线段，确认虚线和相邻共线构件后再调整合并参数。抗锯齿边缘可用小 `--tol` 合并，但不要用过大容差吞掉不同图层。
- `probe` 的 `--col x:y0:y1` 固定列、扫描 y；`--row y:x0:x1` 固定行、扫描 x。用 `probe` 精确读取墙厚、标注界线、圆心与起止端点，而不是从字符图猜。
- `pixmap` 的 bbox 为半开区间 `[x0,x1) × [y0,y1)`；先看局部图确认倒角、腰形孔、文字与复杂节点，再回到数值测量。
- 所有测量值（像素坐标、颜色、端点、厚度）记录到工作笔记或脚本变量，后续建模只消费这些数据。

### 阶段 2：双轴比例标定

从标注层提取横向与纵向至少各一组清晰尺寸跨度，分别换算 `mm/px` 并交叉验证：

- 横向比例：`sx = 标注实际尺寸(mm) / 标注两端点像素跨度(px)`。
- 纵向比例：`sy = 标注实际尺寸(mm) / 标注两端点像素跨度(px)`。
- 同一图纸应满足 `|sx - sy| / ((sx + sy) / 2) <= 1%`；超过 1% 必须报警并排查：是否读错标注、截图标定被缩放/拉伸、存在透视、标注层有角度或端点吸附偏移。
- 以 `sx`/`sy` 的均值或经确认的主方向比例作为 `mm_per_px`，并记录模型原点对应的像素坐标 `(x0, y0)`（模型原点通常取图纸左下角或主要基准线的交点）。
- **取整纪律**：测量换算后的尺寸若落在整数 ±0.1mm 内，取该整数；否则保留实测值（如 `12.37`、`47.82`），不要为了图纸“好看”强行凑整。`px` 到 `mm` 的换算链与取整决定要可复核。

### 阶段 3：几何重建规则

- **直线**：直接使用 `segments` 的游程端点；按图层/线型归类。线宽（`thickness`）反映像素厚度，不要误当作多根导线；构件几何取中心线/边线时先在局部 `pixmap` 确认。
- **圆**：用多条水平/垂直 `probe` 得到弦端点，按多扫描线拟合圆心与半径（如取多条弦的中垂线交点/最小二乘），再检查圆周像素残差；完整圆用 `CIRCLE`，不要用多边形近似。
- **腰形孔/圆弧/圆角**：沿轴向扫描宽度剖面，识别直边与两端半圆，按圆心距和半径还原为 `LWPOLYLINE`（含 bulge）或 `LINE` + `ARC` 组合；保留真实圆心、半径与切点。
- **倒角**：用 `crop`/`pixmap` 查看斜角像素阶梯，在局部坐标中确定倒角两端点与角度，再生成 `LINE` 或闭合多段线；不要把抗锯齿像素误画成多条折线。
- **自定义虚线**：从 `probe` 或 `segments` 读取实线段与间隙的像素长度，乘以 `mm_per_px` 得到 `dash`/`gap`（mm），定义真实 `LINETYPE` 并赋给实体；除非下游明确要求，不要把虚线炸成大量独立短线。
- **真实标注**：优先创建真实 `DIMENSION` 实体（线性/对齐/角度等），把测量出的尺寸界线原点、尺寸线位置和文字作为参数；不要用零散 `LINE` + `TEXT` 伪装标注。
- **主动省略清单**：明确列出并剔除截图 UI（光标、夹点、选择框、窗口边框）、水印、压缩噪点、抗锯齿光晕、重叠描边副本和不可辨识微文字；省略项要在交付说明中列出，不能静默丢失。

### 阶段 4：用 `ezdxf` 生成 R2010 DXF

用 `uv` 隔离运行，模型空间恒定 1:1（单位 mm）：

```bash
uv run --with ezdxf python build_dxf.py
```

```python
import ezdxf
from ezdxf import units

doc = ezdxf.new("R2010", setup=True)
doc.units = units.MM
doc.header["$INSUNITS"] = 4

msp = doc.modelspace()

# 图层：名称、ACI 颜色与线型按截图语义映射
doc.layers.add("OUTLINE", color=3)
doc.layers.add("DIM", color=1)

# 需要自定义虚线时：pattern = [总长, dash, -gap, ...]，单位 mm
if "DASH_10_5" not in doc.linetypes:
    doc.linetypes.add("DASH_10_5", pattern=[15.0, 10.0, -5.0], description="10mm dash / 5mm gap")

# 样式：dimtxsty 必须是文字样式名（字符串），不是 handle
if "CAD_TEXT" not in doc.styles:
    doc.styles.add("CAD_TEXT", font="simplex.shx")

dimstyle = doc.dimstyles.duplicate_entry("EZDXF", "CAD_MM")
dimstyle.dxf.dimlfac = 1.0          # 模型空间 1:1，严禁用 dimlfac 凑显示数字
dimstyle.dxf.dimscale = 1.0
dimstyle.dxf.dimtxsty = "CAD_TEXT"  # 样式名，不是 handle

# 示例：矩形轮廓 + 真实线性标注（坐标全部来自像素测量与比例换算）
msp.add_lwpolyline([(0, 0), (200, 0), (200, 120), (0, 120)], close=True, dxfattribs={"layer": "OUTLINE"})
dim = msp.add_linear_dim(
    base=(0, -12),
    p1=(0, 0),
    p2=(200, 0),
    dimstyle="CAD_MM",
    override={"dimlfac": 1.0},
    dxfattribs={"layer": "DIM"},
)
dim.render()

doc.set_modelspace_vport(height=180, center=(100, 60))

assert len(doc.audit().errors) == 0
doc.saveas("rebuilt.dxf")
```

建模后先自检：全部实体位于模型空间、单位 mm、1:1 坐标、`dimlfac == 1.0`、`dimtxsty` 为有效样式名、`audit().errors` 为空。

### 阶段 5：闭环像素差分校验

使用参数化通用模板 `verify_overlay.py` 把生成的 DXF 按原图像素网格重渲染，做 ±2px 膨胀差分：

```bash
uv run --with ezdxf,numpy,pillow,matplotlib python verify_overlay.py \
  --src shot.png --dxf rebuilt.dxf --out overlay.png \
  --px-mm 4.0 --x0 40 --y0 149 --tol 2
```

- `--px-mm`：每毫米对应像素数（`px/mm`），等于阶段 2 标定值 `mm_per_px` 的倒数。
- `--x0` / `--y0`：模型原点 `(0, 0)` 在原截图中的像素坐标（图像坐标 y 向下，模板已自动翻转 Y 轴）。
- `--tol`：差分容差半径（px，默认 2），对源图与渲染图掩码分别做膨胀后比较。
- 输出图图例：**白色 = 重合，黄色 = 漏画（源图有、DXF 无），红色 = 多画（DXF 有、源图无）**；stdout 输出 `miss` / `extra` 像素数与比例。
- 目标是消除结构性黄/红偏差并让 `miss`/`extra` 降到可接受范围；有偏差时回到阶段 1/3 重新测量修正几何，**不要修改校验图颜色或放宽 `--tol` 来掩盖误差**。

#### `verify_overlay.py`（参数化通用模板）

```python
#!/usr/bin/env python3
"""Render a DXF onto the source screenshot pixel grid and report pixel-diff metrics."""

import argparse
import json
from pathlib import Path

import ezdxf
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from PIL import Image
from ezdxf.addons.drawing import Frontend, RenderContext
from ezdxf.addons.drawing.matplotlib import MatplotlibBackend


def dilate(mask: np.ndarray, radius: int) -> np.ndarray:
    if radius <= 0:
        return mask.copy()
    height, width = mask.shape
    out = np.zeros_like(mask, dtype=bool)
    for dy in range(-radius, radius + 1):
        for dx in range(-radius, radius + 1):
            ys = slice(max(0, -dy), min(height, height - dy))
            yd = slice(max(0, dy), min(height, height + dy))
            xs = slice(max(0, -dx), min(width, width - dx))
            xd = slice(max(0, dx), min(width, width + dx))
            out[yd, xd] |= mask[ys, xs]
    return out


def most_common_rgb(rgb: np.ndarray) -> np.ndarray:
    packed = (
        (rgb[..., 0].astype(np.uint32) << 16)
        | (rgb[..., 1].astype(np.uint32) << 8)
        | rgb[..., 2].astype(np.uint32)
    )
    values, counts = np.unique(packed, return_counts=True)
    key = int(values[int(np.argmax(counts))])
    return np.array([(key >> 16) & 255, (key >> 8) & 255, key & 255], dtype=np.uint8)


def render_dxf_on_grid(
    dxf_path: str,
    width: int,
    height: int,
    px_per_mm: float,
    x0: float,
    y0: float,
) -> np.ndarray:
    doc = ezdxf.readfile(dxf_path)
    msp = doc.modelspace()
    for entity in msp:
        if entity.dxf.get("color", 256) == 0:
            entity.dxf.color = 7

    dpi = 100.0
    fig = plt.figure(figsize=(width / dpi, height / dpi), dpi=dpi, facecolor="black")
    ax = fig.add_axes([0.0, 0.0, 1.0, 1.0], facecolor="black")
    ctx = RenderContext(doc)
    try:
        ctx.set_current_layout(msp)
        ctx.current_layout_properties.set_colors(bg="#000000", fg="#ffffff")
    except Exception:
        pass

    backend = MatplotlibBackend(ax)
    Frontend(ctx, backend).draw_layout(msp, finalize=True)

    # MatplotlibBackend.finalize() 会篡改画布尺寸与等比缩放；
    # 重渲染后必须重置画布尺寸、axes 位置、aspect 与精确的 xlim/ylim。
    fig.set_size_inches(width / dpi, height / dpi, forward=True)
    ax.set_position([0.0, 0.0, 1.0, 1.0])
    ax.set_aspect("auto")
    ax.set_autoscale_on(False)
    ax.set_xlim(-x0 / px_per_mm, (width - x0) / px_per_mm)
    ax.set_ylim((y0 - height) / px_per_mm, y0 / px_per_mm)
    ax.axis("off")

    fig.canvas.draw()
    rgba = np.asarray(fig.canvas.buffer_rgba()).copy()
    plt.close(fig)
    if rgba.shape[0] != height or rgba.shape[1] != width:
        raise RuntimeError(
            f"rendered canvas {rgba.shape[1]}x{rgba.shape[0]} != source {width}x{height}"
        )
    return rgba[..., :3]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--src", required=True, help="source screenshot PNG")
    parser.add_argument("--dxf", required=True, help="DXF to verify")
    parser.add_argument("--out", required=True, help="overlay PNG output path")
    parser.add_argument("--px-mm", required=True, type=float, help="pixels per millimetre (px/mm)")
    parser.add_argument("--x0", type=float, default=0.0, help="source pixel x of model origin")
    parser.add_argument("--y0", type=float, default=0.0, help="source pixel y of model origin")
    parser.add_argument("--tol", type=int, default=2, help="dilation radius in pixels (default: 2)")
    args = parser.parse_args()

    if args.px_mm <= 0:
        parser.error("--px-mm must be > 0")
    if args.tol < 0:
        parser.error("--tol must be >= 0")

    src = np.asarray(Image.open(args.src).convert("RGB"), dtype=np.uint8)
    height, width = src.shape[:2]
    rendered = render_dxf_on_grid(args.dxf, width, height, args.px_mm, args.x0, args.y0)

    background = most_common_rgb(src)
    src_diff = np.max(np.abs(src.astype(np.int16) - background.astype(np.int16)), axis=2)
    dxf_diff = np.max(rendered.astype(np.int16), axis=2)
    src_mask = src_diff > 16
    dxf_mask = dxf_diff > 16

    src_dilated = dilate(src_mask, args.tol)
    dxf_dilated = dilate(dxf_mask, args.tol)

    matched = src_mask & dxf_dilated
    miss = src_mask & ~dxf_dilated
    extra = dxf_mask & ~src_dilated

    overlay = (src.astype(np.float32) * 0.18).astype(np.uint8)
    overlay[matched] = (255, 255, 255)
    overlay[miss] = (255, 230, 0)
    overlay[extra] = (255, 0, 0)

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(overlay).save(out_path)

    src_pixels = int(src_mask.sum())
    dxf_pixels = int(dxf_mask.sum())
    miss_pixels = int(miss.sum())
    extra_pixels = int(extra.sum())
    result = {
        "src": args.src,
        "dxf": args.dxf,
        "out": args.out,
        "px_mm": args.px_mm,
        "x0": args.x0,
        "y0": args.y0,
        "tol": args.tol,
        "src_pixels": src_pixels,
        "dxf_pixels": dxf_pixels,
        "miss": miss_pixels,
        "extra": extra_pixels,
        "miss_ratio": round(miss_pixels / max(src_pixels, 1), 4),
        "extra_ratio": round(extra_pixels / max(dxf_pixels, 1), 4),
    }
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
```

## 3. 硬红线与避坑清单

1. **模型空间恒定 1:1（mm）**：几何坐标即真实毫米值。`dimlfac` 必须锁死 `1.0`；`ezdxf` 内置 `EZDXF` 标注样式默认 `dimlfac=100`，直接复用会把标注数字放大 100 倍。严禁用 `dimlfac` 凑显示数字；需要改变屏幕显示大小只改视口、布局或 `dimscale`。
2. **`dimtxsty` 传样式名而非 handle**：如 `dimstyle.dxf.dimtxsty = "CAD_TEXT"`，并确保该文字样式存在于 `doc.styles`；传 handle 会导致标注样式无效或审计失败。
3. **重渲染必须重置 Matplotlib 画布**：`MatplotlibBackend.finalize()` 会篡改画布尺寸与等比缩放；重渲染后必须显式执行 `fig.set_size_inches(...)`、`ax.set_position([0, 0, 1, 1])`、`ax.set_aspect("auto")`，再设置精确的 `xlim`/`ylim`，否则像素网格对不齐。
4. **优先 `uv run --with ...` 隔离运行**：用 `uv run --with ezdxf,numpy,pillow,matplotlib ...` 避免 `pip` 与 `python` 解释器不一致、全局包污染和节点环境漂移；缺 `uv` 时按主技能 B 节先征求用户同意再代装。
5. **审计必须零错误**：保存前执行 `assert len(doc.audit().errors) == 0`；有错误先修正实体/样式，不要跳过断言交付。
6. **坐标只信测量**：视觉仅用于语义确认；每个关键坐标都要有 `segments`/`probe`/`pixmap` 的像素依据，并保留标定比例与取整记录。
7. **差分闭环不可跳过**：交付前必须跑 `verify_overlay.py`，报告 `miss`/`extra` 指标与残留差异原因；若存在无法消除的边界（透视、无标注、严重压缩），在结论中明确说明，不夸大精度。