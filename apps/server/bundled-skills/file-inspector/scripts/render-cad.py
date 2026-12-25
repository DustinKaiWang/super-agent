# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "ezdxf>=1.1.0",
#   "matplotlib>=3.7.0",
#   "Pillow>=10.0.0",
# ]
# ///
"""High-fidelity CAD renderer (DXF via ezdxf, DWG decoded scene JSON) to PNG.

Features:
- Recursive INSERT expansion (translation, X/Y scale incl. negative mirror, rotation, max depth 8)
- Exact bulge arc sampling for LWPOLYLINE / POLYLINE / highlight polygons
- LINE, ARC, CIRCLE, ELLIPSE, SPLINE, HATCH (boundary + light translucent fill), TEXT/MTEXT/ATTRIB/DIMENSION
- Automatic CJK font detection (Windows / Linux / macOS) with unicode_minus disabled
- World coordinate major/minor grid, ticks, title bar, --bbox zoom, --layers filter
- --queries substring highlighting with red boxes/crosshairs and JSON hit report
- --markers custom point crosshairs
- --highlight regions.json overlay with translucent fills, bold edges, holes, and labels
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import sys
from typing import Any, Dict, List, Optional, Sequence, Tuple

import matplotlib

matplotlib.use("Agg")
import matplotlib.font_manager as fm
import matplotlib.patches as mpatches
import matplotlib.pyplot as plt
from matplotlib.collections import LineCollection
from matplotlib.path import Path as MplPath
from PIL import Image

MAX_INSERT_DEPTH = 8

ACI_COLORS: Dict[int, str] = {
    1: "#c62828",
    2: "#b8860b",
    3: "#2e7d32",
    4: "#00838f",
    5: "#1565c0",
    6: "#ad1457",
    7: "#1f2328",
    8: "#616161",
    9: "#9e9e9e",
}

HIGHLIGHT_PALETTE = [
    "#ff5722",
    "#0288d1",
    "#7b1fa2",
    "#2e7d32",
    "#ef6c00",
    "#c2185b",
    "#00838f",
]

UNITS_MAP: Dict[int, str] = {
    0: "unitless",
    1: "in",
    2: "ft",
    3: "mi",
    4: "mm",
    5: "cm",
    6: "m",
    7: "km",
}

FONT_CANDIDATES_BY_PLATFORM: Dict[str, List[str]] = {
    "win32": [
        "Microsoft YaHei",
        "Microsoft YaHei UI",
        "SimHei",
        "SimSun",
        "NSimSun",
        "FangSong",
        "KaiTi",
    ],
    "darwin": [
        "PingFang SC",
        "Hiragino Sans GB",
        "Heiti SC",
        "STHeiti",
        "Arial Unicode MS",
    ],
    "linux": [
        "Noto Sans CJK SC",
        "Noto Sans CJK JP",
        "WenQuanYi Micro Hei",
        "WenQuanYi Zen Hei",
        "Droid Sans Fallback",
        "Source Han Sans SC",
    ],
}

ALL_CJK_FALLBACKS = [
    "Microsoft YaHei",
    "SimHei",
    "SimSun",
    "Noto Sans CJK SC",
    "WenQuanYi Micro Hei",
    "PingFang SC",
    "Heiti SC",
    "Droid Sans Fallback",
    "DejaVu Sans",
]

MTEXT_CTRL_RE = re.compile(r"\\[ACFHQTWpfqacfhltwo][^;\\]*;|\\[LlOoKk]")
MTEXT_UNICODE_RE = re.compile(r"\\U\+([0-9A-Fa-f]{4})")
MTEXT_STACK_RE = re.compile(r"\\S([^;^#]+)[/^#]([^;]+);")


def configure_cjk_font() -> Tuple[Optional[str], List[str]]:
    warnings: List[str] = []
    available = {f.name: f.name for f in fm.fontManager.ttflist}
    available_lower = {name.lower(): name for name in available}

    candidates = list(FONT_CANDIDATES_BY_PLATFORM.get(sys.platform, []))
    for name in ALL_CJK_FALLBACKS:
        if name not in candidates:
            candidates.append(name)

    chosen: Optional[str] = None
    for cand in candidates:
        matched = available_lower.get(cand.lower())
        if matched:
            chosen = matched
            break

    if not chosen:
        for name in available:
            lower = name.lower()
            if any(tok in lower for tok in ("cjk", "yahei", "simhei", "simsun", "pingfang", "wenquanyi", "hei", "song")):
                chosen = name
                break

    if chosen:
        plt.rcParams["font.sans-serif"] = [chosen, "DejaVu Sans"]
        plt.rcParams["font.family"] = "sans-serif"
    else:
        warnings.append("No CJK font detected; Chinese characters may render as fallback boxes.")
        plt.rcParams["font.sans-serif"] = ["DejaVu Sans"]
    plt.rcParams["axes.unicode_minus"] = False
    return chosen, warnings


def clean_cad_text(raw: Any) -> str:
    if raw is None:
        return ""
    text = str(raw)
    text = text.replace("\\P", "\n").replace("\\p", "\n")
    text = text.replace("\\~", " ")
    text = text.replace("\\{", "{").replace("\\}", "}")
    text = MTEXT_UNICODE_RE.sub(lambda m: chr(int(m.group(1), 16)), text)
    text = MTEXT_STACK_RE.sub(lambda m: f"{m.group(1)}/{m.group(2)}", text)
    text = MTEXT_CTRL_RE.sub("", text)
    text = text.replace("{", "").replace("}", "")
    text = re.sub(r"%%[Cc]", "∅", text)
    text = re.sub(r"%%[Dd]", "°", text)
    text = re.sub(r"%%[Pp]", "±", text)
    text = text.replace("%%%", "%")
    text = re.sub(r"[ \t]+", " ", text)
    return text.strip()


def aci_to_hex(aci: Optional[int], default: str = "#1f2328") -> str:
    if aci is None:
        return default
    try:
        idx = abs(int(aci))
    except (TypeError, ValueError):
        return default
    if idx in ACI_COLORS:
        return ACI_COLORS[idx]
    if 10 <= idx <= 249:
        hue = ((idx - 10) * 1.5) % 360.0
        s, l = 0.55, 0.38
        c = (1.0 - abs(2.0 * l - 1.0)) * s
        x = c * (1.0 - abs((hue / 60.0) % 2.0 - 1.0))
        m = l - c / 2.0
        if hue < 60:
            r, g, b = c, x, 0.0
        elif hue < 120:
            r, g, b = x, c, 0.0
        elif hue < 180:
            r, g, b = 0.0, c, x
        elif hue < 240:
            r, g, b = 0.0, x, c
        elif hue < 300:
            r, g, b = x, 0.0, c
        else:
            r, g, b = c, 0.0, x
        return f"#{int(round((r + m) * 255)):02x}{int(round((g + m) * 255)):02x}{int(round((b + m) * 255)):02x}"
    if 250 <= idx <= 255:
        grey = 0x33 + (idx - 250) * 0x1F
        return f"#{grey:02x}{grey:02x}{grey:02x}"
    return default


def true_color_to_hex(tc: Any) -> Optional[str]:
    if tc is None:
        return None
    try:
        val = int(tc) & 0xFFFFFF
        return f"#{val:06x}"
    except (TypeError, ValueError):
        return None


# 2D affine matrix: (a, b, c, d, tx, ty)
# x' = a*x + b*y + tx
# y' = c*x + d*y + ty
Mat2D = Tuple[float, float, float, float, float, float]
IDENTITY: Mat2D = (1.0, 0.0, 0.0, 1.0, 0.0, 0.0)


def mat_mul(m1: Mat2D, m2: Mat2D) -> Mat2D:
    a1, b1, c1, d1, tx1, ty1 = m1
    a2, b2, c2, d2, tx2, ty2 = m2
    return (
        a1 * a2 + b1 * c2,
        a1 * b2 + b1 * d2,
        c1 * a2 + d1 * c2,
        c1 * b2 + d1 * d2,
        a1 * tx2 + b1 * ty2 + tx1,
        c1 * tx2 + d1 * ty2 + ty1,
    )


def make_insert_matrix(
    ins_x: float,
    ins_y: float,
    scale_x: float = 1.0,
    scale_y: float = 1.0,
    rotation_deg: float = 0.0,
    base_x: float = 0.0,
    base_y: float = 0.0,
) -> Mat2D:
    rad = math.radians(rotation_deg or 0.0)
    cos_r = math.cos(rad)
    sin_r = math.sin(rad)
    sx = 1.0 if scale_x == 0 else scale_x
    sy = 1.0 if scale_y == 0 else scale_y
    # Translate by (-base_x, -base_y), scale (sx, sy), rotate by rad, translate by (ins_x, ins_y)
    a = cos_r * sx
    b = -sin_r * sy
    c = sin_r * sx
    d = cos_r * sy
    tx = ins_x - (a * base_x + b * base_y)
    ty = ins_y - (c * base_x + d * base_y)
    return (a, b, c, d, tx, ty)


def transform_pt(m: Mat2D, x: float, y: float) -> Tuple[float, float]:
    a, b, c, d, tx, ty = m
    return (a * x + b * y + tx, c * x + d * y + ty)


def transform_angle(m: Mat2D, deg: float) -> float:
    rad = math.radians(deg)
    vx, vy = math.cos(rad), math.sin(rad)
    a, b, c, d, _, _ = m
    nx = a * vx + b * vy
    ny = c * vx + d * vy
    return math.degrees(math.atan2(ny, nx))


def mat_det(m: Mat2D) -> float:
    return m[0] * m[3] - m[1] * m[2]


def mat_scale_estimate(m: Mat2D) -> float:
    sx = math.hypot(m[0], m[2])
    sy = math.hypot(m[1], m[3])
    return 0.5 * (sx + sy)


def sample_bulge_segment(
    p1: Tuple[float, float],
    p2: Tuple[float, float],
    bulge: float,
    min_segs: int = 12,
    max_segs: int = 72,
) -> List[Tuple[float, float]]:
    """Sample a CAD bulge arc segment from p1 to p2 (inclusive of p2, excluding p1)."""
    if not bulge or abs(bulge) < 1e-9:
        return [p2]
    x1, y1 = p1
    x2, y2 = p2
    dx = x2 - x1
    dy = y2 - y1
    chord = math.hypot(dx, dy)
    if chord < 1e-12:
        return [p2]

    theta = 4.0 * math.atan(bulge)  # signed sweep angle
    half_theta = abs(theta) / 2.0
    sin_half = math.sin(half_theta)
    if sin_half < 1e-12:
        return [p2]
    radius = chord / (2.0 * sin_half)
    # Signed distance from chord midpoint to center along left normal
    dist_to_center = (chord * (1.0 - bulge * bulge)) / (4.0 * bulge)
    mx = (x1 + x2) * 0.5
    my = (y1 + y2) * 0.5
    nx = -dy / chord
    ny = dx / chord
    cx = mx + nx * dist_to_center
    cy = my + ny * dist_to_center

    start_angle = math.atan2(y1 - cy, x1 - cx)
    segs = max(min_segs, min(max_segs, int(math.ceil(abs(math.degrees(theta)) / 5.0))))
    pts: List[Tuple[float, float]] = []
    for i in range(1, segs):
        ang = start_angle + theta * (i / segs)
        pts.append((cx + radius * math.cos(ang), cy + radius * math.sin(ang)))
    pts.append(p2)
    return pts


def sample_polyline_vertices(
    vertices: Sequence[Tuple[float, float, float]],
    closed: bool = False,
) -> List[Tuple[float, float]]:
    """Convert [(x, y, bulge), ...] into smoothly sampled polyline points."""
    n = len(vertices)
    if n == 0:
        return []
    if n == 1:
        return [(vertices[0][0], vertices[0][1])]
    pts: List[Tuple[float, float]] = [(vertices[0][0], vertices[0][1])]
    limit = n if closed else n - 1
    for i in range(limit):
        x1, y1, bulge = vertices[i]
        x2, y2, _ = vertices[(i + 1) % n]
        pts.extend(sample_bulge_segment((x1, y1), (x2, y2), bulge))
    return pts


def sample_arc_points(
    cx: float,
    cy: float,
    radius: float,
    start_deg: float,
    end_deg: float,
    min_segs: int = 16,
    max_segs: int = 96,
) -> List[Tuple[float, float]]:
    if radius <= 0:
        return []
    sweep = end_deg - start_deg
    while sweep <= 0:
        sweep += 360.0
    if sweep > 360.0:
        sweep = 360.0
    segs = max(min_segs, min(max_segs, int(math.ceil(sweep / 4.0))))
    pts: List[Tuple[float, float]] = []
    for i in range(segs + 1):
        ang = math.radians(start_deg + sweep * (i / segs))
        pts.append((cx + radius * math.cos(ang), cy + radius * math.sin(ang)))
    return pts


def sample_circle_points(cx: float, cy: float, radius: float, segs: int = 72) -> List[Tuple[float, float]]:
    if radius <= 0:
        return []
    return [
        (cx + radius * math.cos(2.0 * math.pi * i / segs), cy + radius * math.sin(2.0 * math.pi * i / segs))
        for i in range(segs + 1)
    ]


def bbox_from_points(pts: Sequence[Tuple[float, float]]) -> Optional[Tuple[float, float, float, float]]:
    if not pts:
        return None
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    return (min(xs), min(ys), max(xs), max(ys))


def bbox_intersects(a: Tuple[float, float, float, float], b: Tuple[float, float, float, float]) -> bool:
    return not (a[2] < b[0] or a[0] > b[2] or a[3] < b[1] or a[1] > b[3])


def parse_bbox_arg(raw: Optional[str]) -> Optional[Tuple[float, float, float, float]]:
    if not raw:
        return None
    parts = [p.strip() for p in str(raw).split(",")]
    if len(parts) != 4:
        raise ValueError("--bbox must be four comma-separated numbers: x1,y1,x2,y2")
    vals = [float(p) for p in parts]
    return (min(vals[0], vals[2]), min(vals[1], vals[3]), max(vals[0], vals[2]), max(vals[1], vals[3]))


def parse_layers_arg(raw: Optional[str]) -> Optional[set]:
    if not raw:
        return None
    items = {p.strip().lower() for p in str(raw).split(",") if p.strip()}
    return items if items else None


def parse_queries_arg(raw: Optional[str]) -> List[str]:
    if not raw:
        return []
    return [p.strip() for p in str(raw).split(",") if p.strip()]


def parse_markers_arg(raw: Optional[str]) -> List[Tuple[float, float, str]]:
    if not raw:
        return []
    result: List[Tuple[float, float, str]] = []
    for token in str(raw).split(";"):
        tok = token.strip()
        if not tok:
            continue
        label = ""
        if ":" in tok:
            coord_part, label = tok.split(":", 1)
            label = label.strip()
        else:
            coord_part = tok
        coords = [c.strip() for c in coord_part.split(",")]
        if len(coords) != 2:
            continue
        try:
            result.append((float(coords[0]), float(coords[1]), label))
        except ValueError:
            continue
    return result


class RenderCollector:
    """Collects transformed world-space primitives for Matplotlib rendering."""

    def __init__(self, layer_filter: Optional[set] = None) -> None:
        self.layer_filter = layer_filter
        self.segments: List[List[Tuple[float, float]]] = []
        self.segment_colors: List[str] = []
        self.segment_widths: List[float] = []
        self.hatches: List[Tuple[List[List[Tuple[float, float]]], str]] = []
        self.texts: List[Dict[str, Any]] = []
        self.entity_counts: Dict[str, int] = {}
        self.warnings: List[str] = []
        self._min_x = math.inf
        self._min_y = math.inf
        self._max_x = -math.inf
        self._max_y = -math.inf
        self._has_geom = False

    def _bump(self, etype: str) -> None:
        self.entity_counts[etype] = self.entity_counts.get(etype, 0) + 1

    def layer_allowed(self, layer: str) -> bool:
        if self.layer_filter is None:
            return True
        return (layer or "0").lower() in self.layer_filter

    def _update_bounds(self, pts: Sequence[Tuple[float, float]]) -> None:
        for x, y in pts:
            if not (math.isfinite(x) and math.isfinite(y)):
                continue
            self._has_geom = True
            if x < self._min_x:
                self._min_x = x
            if x > self._max_x:
                self._max_x = x
            if y < self._min_y:
                self._min_y = y
            if y > self._max_y:
                self._max_y = y

    def add_polyline(self, pts: Sequence[Tuple[float, float]], color: str, width: float = 0.75, etype: str = "LINE") -> None:
        clean = [(float(x), float(y)) for x, y in pts if math.isfinite(x) and math.isfinite(y)]
        if len(clean) < 2:
            return
        self.segments.append(clean)
        self.segment_colors.append(color)
        self.segment_widths.append(width)
        self._update_bounds(clean)
        self._bump(etype)

    def add_hatch(self, loops: List[List[Tuple[float, float]]], color: str) -> None:
        valid_loops: List[List[Tuple[float, float]]] = []
        for loop in loops:
            clean = [(float(x), float(y)) for x, y in loop if math.isfinite(x) and math.isfinite(y)]
            if len(clean) >= 3:
                if clean[0] != clean[-1]:
                    clean.append(clean[0])
                valid_loops.append(clean)
                self._update_bounds(clean)
        if valid_loops:
            self.hatches.append((valid_loops, color))
            self._bump("HATCH")

    def add_text(
        self,
        text: str,
        x: float,
        y: float,
        height: float,
        rotation: float,
        layer: str,
        color: str,
        kind: str = "TEXT",
    ) -> None:
        cleaned = clean_cad_text(text)
        if not cleaned or not (math.isfinite(x) and math.isfinite(y)):
            return
        self.texts.append(
            {
                "text": cleaned,
                "x": float(x),
                "y": float(y),
                "height": max(0.0, float(height or 0.0)),
                "rotation": float(rotation or 0.0),
                "layer": layer or "0",
                "color": color,
                "kind": kind,
            }
        )
        self._update_bounds([(x, y)])
        self._bump(kind)

    @property
    def bounds(self) -> Optional[Tuple[float, float, float, float]]:
        if not self._has_geom:
            return None
        return (self._min_x, self._min_y, self._max_x, self._max_y)


def _resolve_ezdxf_color(entity: Any, doc: Any, default: str = "#1f2328") -> str:
    try:
        rgb = entity.rgb
        if rgb is not None:
            return f"#{rgb[0]:02x}{rgb[1]:02x}{rgb[2]:02x}"
    except Exception:
        pass
    try:
        aci = entity.dxf.color
    except Exception:
        aci = 256
    if aci == 256:  # BYLAYER
        try:
            layer_name = entity.dxf.layer
            layer = doc.layers.get(layer_name)
            if layer is not None:
                if layer.rgb is not None:
                    r, g, b = layer.rgb
                    return f"#{r:02x}{g:02x}{b:02x}"
                return aci_to_hex(layer.color, default)
        except Exception:
            pass
        return default
    if aci == 0:  # BYBLOCK
        return default
    return aci_to_hex(aci, default)


def _collect_ezdxf_hatch_loops(entity: Any, mat: Mat2D) -> List[List[Tuple[float, float]]]:
    loops: List[List[Tuple[float, float]]] = []
    try:
        for path in entity.paths:
            loop_pts: List[Tuple[float, float]] = []
            if hasattr(path, "vertices") and path.vertices:
                verts = []
                for v in path.vertices:
                    if len(v) >= 3:
                        verts.append((float(v[0]), float(v[1]), float(v[2])))
                    else:
                        verts.append((float(v[0]), float(v[1]), 0.0))
                sampled = sample_polyline_vertices(verts, closed=True)
                loop_pts = [transform_pt(mat, px, py) for px, py in sampled]
            elif hasattr(path, "edges") and path.edges:
                for edge in path.edges:
                    etype = type(edge).__name__
                    if etype == "LineEdge":
                        p1 = transform_pt(mat, float(edge.start[0]), float(edge.start[1]))
                        p2 = transform_pt(mat, float(edge.end[0]), float(edge.end[1]))
                        if not loop_pts:
                            loop_pts.append(p1)
                        loop_pts.append(p2)
                    elif etype == "ArcEdge":
                        cx, cy = float(edge.center[0]), float(edge.center[1])
                        r = float(edge.radius)
                        sa, ea = float(edge.start_angle), float(edge.end_angle)
                        if getattr(edge, "ccw", True):
                            arc_pts = sample_arc_points(cx, cy, r, sa, ea)
                        else:
                            arc_pts = list(reversed(sample_arc_points(cx, cy, r, ea, sa)))
                        for px, py in arc_pts:
                            loop_pts.append(transform_pt(mat, px, py))
                    elif etype == "EllipseEdge":
                        cx, cy = float(edge.center[0]), float(edge.center[1])
                        mx, my = float(edge.major_axis[0]), float(edge.major_axis[1])
                        ratio = float(edge.ratio)
                        sa = math.radians(float(edge.start_angle))
                        ea = math.radians(float(edge.end_angle))
                        if ea <= sa:
                            ea += 2.0 * math.pi
                        major = math.hypot(mx, my)
                        minor = major * ratio
                        rot = math.atan2(my, mx)
                        for i in range(37):
                            t = sa + (ea - sa) * (i / 36.0)
                            lx = major * math.cos(t)
                            ly = minor * math.sin(t)
                            wx = cx + lx * math.cos(rot) - ly * math.sin(rot)
                            wy = cy + lx * math.sin(rot) + ly * math.cos(rot)
                            loop_pts.append(transform_pt(mat, wx, wy))
                    elif etype == "SplineEdge":
                        cps = getattr(edge, "control_points", None) or getattr(edge, "fit_points", None) or []
                        for cp in cps:
                            loop_pts.append(transform_pt(mat, float(cp[0]), float(cp[1])))
            if len(loop_pts) >= 3:
                loops.append(loop_pts)
    except Exception:
        pass
    return loops


def _walk_ezdxf_entity(
    entity: Any,
    doc: Any,
    collector: RenderCollector,
    mat: Mat2D,
    depth: int,
    parent_layer: str,
    parent_color: Optional[str],
    visited_blocks: Tuple[str, ...],
) -> None:
    dxftype = entity.dxftype()
    try:
        raw_layer = entity.dxf.layer or "0"
    except Exception:
        raw_layer = "0"
    effective_layer = parent_layer if raw_layer == "0" and depth > 0 else raw_layer

    if dxftype != "INSERT" and not collector.layer_allowed(effective_layer):
        return

    color = _resolve_ezdxf_color(entity, doc, default=parent_color or "#1f2328")
    if color == "#1f2328" and parent_color and getattr(entity.dxf, "color", 256) == 0:
        color = parent_color

    if dxftype == "INSERT":
        if depth >= MAX_INSERT_DEPTH:
            collector.warnings.append(f"INSERT depth limit ({MAX_INSERT_DEPTH}) reached for block '{getattr(entity.dxf, 'name', '')}'.")
            return
        block_name = getattr(entity.dxf, "name", "")
        if not block_name or block_name in visited_blocks:
            return
        block = doc.blocks.get(block_name)
        if block is None:
            return
        ins = entity.dxf.insert
        sx = float(getattr(entity.dxf, "xscale", 1.0) or 1.0)
        sy = float(getattr(entity.dxf, "yscale", 1.0) or 1.0)
        rot = float(getattr(entity.dxf, "rotation", 0.0) or 0.0)
        bp = getattr(block.block.dxf, "base_point", (0.0, 0.0, 0.0))
        local_mat = make_insert_matrix(float(ins.x), float(ins.y), sx, sy, rot, float(bp[0]), float(bp[1]))
        next_mat = mat_mul(mat, local_mat)
        for sub in block:
            _walk_ezdxf_entity(
                sub,
                doc,
                collector,
                next_mat,
                depth + 1,
                effective_layer,
                color,
                visited_blocks + (block_name,),
            )
        # Emit ATTRIBs attached to this INSERT in world coordinates (transformed by parent mat)
        for attrib in getattr(entity, "attribs", []):
            alayer = getattr(attrib.dxf, "layer", effective_layer) or effective_layer
            if not collector.layer_allowed(alayer):
                continue
            pt = getattr(attrib.dxf, "insert", (0.0, 0.0, 0.0))
            wx, wy = transform_pt(mat, float(pt[0]), float(pt[1]))
            h = float(getattr(attrib.dxf, "height", 0.0) or 0.0) * mat_scale_estimate(mat)
            arot = transform_angle(mat, float(getattr(attrib.dxf, "rotation", 0.0) or 0.0))
            acolor = _resolve_ezdxf_color(attrib, doc, default=color)
            collector.add_text(getattr(attrib.dxf, "text", ""), wx, wy, h, arot, alayer, acolor, kind="ATTRIB")
        return

    if dxftype == "LINE":
        p1 = transform_pt(mat, float(entity.dxf.start.x), float(entity.dxf.start.y))
        p2 = transform_pt(mat, float(entity.dxf.end.x), float(entity.dxf.end.y))
        collector.add_polyline([p1, p2], color, width=0.8, etype="LINE")
        return

    if dxftype == "LWPOLYLINE":
        verts = []
        for x, y, _sw, _ew, bulge in entity.get_points("xyseb"):
            verts.append((float(x), float(y), float(bulge or 0.0)))
        sampled = sample_polyline_vertices(verts, closed=bool(entity.closed))
        wpts = [transform_pt(mat, px, py) for px, py in sampled]
        collector.add_polyline(wpts, color, width=0.95, etype="LWPOLYLINE")
        return

    if dxftype == "POLYLINE":
        verts = []
        for v in entity.vertices:
            loc = v.dxf.location
            bulge = float(getattr(v.dxf, "bulge", 0.0) or 0.0)
            verts.append((float(loc.x), float(loc.y), bulge))
        sampled = sample_polyline_vertices(verts, closed=bool(entity.is_closed))
        wpts = [transform_pt(mat, px, py) for px, py in sampled]
        collector.add_polyline(wpts, color, width=0.95, etype="POLYLINE")
        return

    if dxftype == "CIRCLE":
        c = entity.dxf.center
        r = float(entity.dxf.radius)
        pts = sample_circle_points(float(c.x), float(c.y), r)
        wpts = [transform_pt(mat, px, py) for px, py in pts]
        collector.add_polyline(wpts, color, width=0.85, etype="CIRCLE")
        return

    if dxftype == "ARC":
        c = entity.dxf.center
        r = float(entity.dxf.radius)
        pts = sample_arc_points(float(c.x), float(c.y), r, float(entity.dxf.start_angle), float(entity.dxf.end_angle))
        wpts = [transform_pt(mat, px, py) for px, py in pts]
        collector.add_polyline(wpts, color, width=0.85, etype="ARC")
        return

    if dxftype == "ELLIPSE":
        try:
            pts = [(float(p.x), float(p.y)) for p in entity.flattening(0.05)]
        except Exception:
            c = entity.dxf.center
            ma = entity.dxf.major_axis
            ratio = float(entity.dxf.ratio)
            sp = float(getattr(entity.dxf, "start_param", 0.0))
            ep = float(getattr(entity.dxf, "end_param", 2.0 * math.pi))
            if ep <= sp:
                ep += 2.0 * math.pi
            major = math.hypot(float(ma.x), float(ma.y))
            minor = major * ratio
            rot = math.atan2(float(ma.y), float(ma.x))
            pts = []
            for i in range(65):
                t = sp + (ep - sp) * (i / 64.0)
                lx = major * math.cos(t)
                ly = minor * math.sin(t)
                pts.append((float(c.x) + lx * math.cos(rot) - ly * math.sin(rot), float(c.y) + lx * math.sin(rot) + ly * math.cos(rot)))
        wpts = [transform_pt(mat, px, py) for px, py in pts]
        collector.add_polyline(wpts, color, width=0.8, etype="ELLIPSE")
        return

    if dxftype == "SPLINE":
        try:
            pts = [(float(p.x), float(p.y)) for p in entity.flattening(0.05)]
        except Exception:
            cps = getattr(entity, "control_points", [])
            pts = [(float(p[0]), float(p[1])) for p in cps]
        wpts = [transform_pt(mat, px, py) for px, py in pts]
        collector.add_polyline(wpts, color, width=0.8, etype="SPLINE")
        return

    if dxftype == "HATCH":
        loops = _collect_ezdxf_hatch_loops(entity, mat)
        if loops:
            collector.add_hatch(loops, color)
        return

    if dxftype == "TEXT":
        pt = getattr(entity.dxf, "insert", (0.0, 0.0, 0.0))
        wx, wy = transform_pt(mat, float(pt[0]), float(pt[1]))
        h = float(getattr(entity.dxf, "height", 0.0) or 0.0) * mat_scale_estimate(mat)
        rot = transform_angle(mat, float(getattr(entity.dxf, "rotation", 0.0) or 0.0))
        collector.add_text(getattr(entity.dxf, "text", ""), wx, wy, h, rot, effective_layer, color, kind="TEXT")
        return

    if dxftype == "MTEXT":
        pt = getattr(entity.dxf, "insert", (0.0, 0.0, 0.0))
        wx, wy = transform_pt(mat, float(pt[0]), float(pt[1]))
        h = float(getattr(entity.dxf, "char_height", 0.0) or 0.0) * mat_scale_estimate(mat)
        rot = transform_angle(mat, float(getattr(entity.dxf, "rotation", 0.0) or 0.0))
        raw_text = ""
        try:
            raw_text = entity.plain_text()
        except Exception:
            raw_text = getattr(entity, "text", "")
        collector.add_text(raw_text, wx, wy, h, rot, effective_layer, color, kind="MTEXT")
        return

    if dxftype == "DIMENSION":
        raw_txt = getattr(entity.dxf, "text", "") or ""
        if not raw_txt or raw_txt == "<>":
            try:
                meas = entity.get_measurement()
                if isinstance(meas, (int, float)):
                    raw_txt = f"{meas:.4g}"
            except Exception:
                pass
        pt = getattr(entity.dxf, "text_midpoint", None) or getattr(entity.dxf, "defpoint", (0.0, 0.0, 0.0))
        wx, wy = transform_pt(mat, float(pt[0]), float(pt[1]))
        collector.add_text(raw_txt, wx, wy, 0.0, 0.0, effective_layer, color, kind="DIMENSION")
        # Draw dimension line if defpoint2/3 available
        try:
            dp2 = entity.dxf.defpoint2
            dp3 = entity.dxf.defpoint3
            p2 = transform_pt(mat, float(dp2.x), float(dp2.y))
            p3 = transform_pt(mat, float(dp3.x), float(dp3.y))
            collector.add_polyline([p2, p3], color, width=0.55, etype="DIMENSION")
        except Exception:
            pass
        return


def load_from_dxf(dxf_path: str, layer_filter: Optional[set]) -> Tuple[RenderCollector, Dict[str, Any]]:
    import ezdxf
    from ezdxf import recover

    recover_notes: List[str] = []
    try:
        doc = ezdxf.readfile(dxf_path)
    except Exception as first_err:
        doc, auditor = recover.readfile(dxf_path)
        recover_notes.append(f"ezdxf.recover used after readfile error: {first_err}")
        if auditor.errors:
            recover_notes.append(f"ezdxf.recover fixed {len(auditor.errors)} DXF error(s).")
    collector = RenderCollector(layer_filter=layer_filter)
    collector.warnings.extend(recover_notes)
    msp = doc.modelspace()
    for entity in msp:
        _walk_ezdxf_entity(entity, doc, collector, IDENTITY, 0, "0", None, ())

    insunits = doc.header.get("$INSUNITS", 0)
    unit_label = UNITS_MAP.get(int(insunits or 0), "unitless")
    meta = {
        "inputKind": "dxf",
        "acadVersion": doc.dxfversion,
        "unit": unit_label,
    }
    return collector, meta


def _scene_color(item: Dict[str, Any], layer_colors: Dict[str, str], parent_color: Optional[str]) -> str:
    tc = true_color_to_hex(item.get("trueColor"))
    if tc:
        return tc
    aci = item.get("color")
    if aci is not None:
        try:
            idx = int(aci)
            if 0 < idx < 256:
                return aci_to_hex(idx)
            if idx == 0 and parent_color:
                return parent_color
        except (TypeError, ValueError):
            pass
    layer = str(item.get("layer") or "0")
    return layer_colors.get(layer.lower(), parent_color or "#1f2328")


def _extract_scene_hatch_loops(hatch: Dict[str, Any], mat: Mat2D) -> List[List[Tuple[float, float]]]:
    loops: List[List[Tuple[float, float]]] = []
    raw_loops = hatch.get("loops") or hatch.get("paths") or hatch.get("boundaryPaths") or hatch.get("boundary_paths") or []
    for lp in raw_loops:
        verts_raw = None
        if isinstance(lp, dict):
            verts_raw = lp.get("vertices") or lp.get("points") or lp.get("pts")
        elif isinstance(lp, list):
            verts_raw = lp
        if not verts_raw:
            continue
        verts: List[Tuple[float, float, float]] = []
        for v in verts_raw:
            if isinstance(v, dict):
                x = float(v.get("x", 0.0))
                y = float(v.get("y", 0.0))
                b = float(v.get("bulge", v.get("b", 0.0)) or 0.0)
                verts.append((x, y, b))
            elif isinstance(v, (list, tuple)) and len(v) >= 2:
                b = float(v[2]) if len(v) >= 3 else 0.0
                verts.append((float(v[0]), float(v[1]), b))
        if len(verts) >= 3:
            sampled = sample_polyline_vertices(verts, closed=True)
            loops.append([transform_pt(mat, px, py) for px, py in sampled])
    return loops


def _walk_scene_container(
    container: Dict[str, Any],
    block_defs: Dict[str, Any],
    layer_colors: Dict[str, str],
    collector: RenderCollector,
    mat: Mat2D,
    depth: int,
    parent_layer: str,
    parent_color: Optional[str],
    visited_blocks: Tuple[str, ...],
) -> None:
    for item in container.get("geometry") or []:
        if not isinstance(item, dict):
            continue
        raw_layer = str(item.get("layer") or "0")
        eff_layer = parent_layer if raw_layer == "0" and depth > 0 else raw_layer
        if not collector.layer_allowed(eff_layer):
            continue
        color = _scene_color(item, layer_colors, parent_color)
        etype = str(item.get("type") or "").upper()
        if etype == "LINE":
            if "x1" in item and "x2" in item:
                p1 = transform_pt(mat, float(item["x1"]), float(item["y1"]))
                p2 = transform_pt(mat, float(item["x2"]), float(item["y2"]))
                collector.add_polyline([p1, p2], color, width=0.8, etype="LINE")
            elif isinstance(item.get("points"), list) and len(item["points"]) >= 2:
                p1 = transform_pt(mat, float(item["points"][0][0]), float(item["points"][0][1]))
                p2 = transform_pt(mat, float(item["points"][1][0]), float(item["points"][1][1]))
                collector.add_polyline([p1, p2], color, width=0.8, etype="LINE")
        elif etype in ("LWPOLYLINE", "POLYLINE"):
            verts: List[Tuple[float, float, float]] = []
            if isinstance(item.get("vertices"), list) and item["vertices"]:
                for v in item["vertices"]:
                    if isinstance(v, dict):
                        verts.append((float(v.get("x", 0.0)), float(v.get("y", 0.0)), float(v.get("bulge", 0.0) or 0.0)))
                    elif isinstance(v, (list, tuple)) and len(v) >= 2:
                        b = float(v[2]) if len(v) >= 3 else 0.0
                        verts.append((float(v[0]), float(v[1]), b))
            elif isinstance(item.get("points"), list):
                for p in item["points"]:
                    if isinstance(p, (list, tuple)) and len(p) >= 2:
                        verts.append((float(p[0]), float(p[1]), 0.0))
            sampled = sample_polyline_vertices(verts, closed=bool(item.get("closed")))
            wpts = [transform_pt(mat, px, py) for px, py in sampled]
            collector.add_polyline(wpts, color, width=0.95, etype=etype)
        elif etype == "CIRCLE":
            cx = float(item.get("cx", item.get("x", 0.0)))
            cy = float(item.get("cy", item.get("y", 0.0)))
            r = float(item.get("radius", 0.0) or 0.0)
            pts = sample_circle_points(cx, cy, r)
            collector.add_polyline([transform_pt(mat, px, py) for px, py in pts], color, width=0.85, etype="CIRCLE")
        elif etype == "ARC":
            cx = float(item.get("cx", item.get("x", 0.0)))
            cy = float(item.get("cy", item.get("y", 0.0)))
            r = float(item.get("radius", 0.0) or 0.0)
            sa = float(item.get("startAngle", 0.0) or 0.0)
            ea = float(item.get("endAngle", 90.0) or 90.0)
            pts = sample_arc_points(cx, cy, r, sa, ea)
            collector.add_polyline([transform_pt(mat, px, py) for px, py in pts], color, width=0.85, etype="ARC")
        elif etype == "ELLIPSE":
            cx = float(item.get("cx", item.get("x", 0.0)))
            cy = float(item.get("cy", item.get("y", 0.0)))
            rx = float(item.get("rx", item.get("majorRadius", 1.0)) or 1.0)
            ry = float(item.get("ry", item.get("minorRadius", rx)) or rx)
            rot = math.radians(float(item.get("rotation", 0.0) or 0.0))
            pts = []
            for i in range(65):
                t = 2.0 * math.pi * (i / 64.0)
                lx, ly = rx * math.cos(t), ry * math.sin(t)
                pts.append((cx + lx * math.cos(rot) - ly * math.sin(rot), cy + lx * math.sin(rot) + ly * math.cos(rot)))
            collector.add_polyline([transform_pt(mat, px, py) for px, py in pts], color, width=0.8, etype="ELLIPSE")
        elif etype == "SPLINE":
            pts_raw = item.get("points") or item.get("controlPoints") or []
            pts = [transform_pt(mat, float(p[0]), float(p[1])) for p in pts_raw if isinstance(p, (list, tuple)) and len(p) >= 2]
            collector.add_polyline(pts, color, width=0.8, etype="SPLINE")

    for hatch in container.get("hatches") or []:
        if not isinstance(hatch, dict):
            continue
        raw_layer = str(hatch.get("layer") or "0")
        eff_layer = parent_layer if raw_layer == "0" and depth > 0 else raw_layer
        if not collector.layer_allowed(eff_layer):
            continue
        color = _scene_color(hatch, layer_colors, parent_color)
        loops = _extract_scene_hatch_loops(hatch, mat)
        if loops:
            collector.add_hatch(loops, color)

    for key, kind in (("texts", "TEXT"), ("attribs", "ATTRIB"), ("dimensions", "DIMENSION")):
        for item in container.get(key) or []:
            if not isinstance(item, dict):
                continue
            raw_layer = str(item.get("layer") or "0")
            eff_layer = parent_layer if raw_layer == "0" and depth > 0 else raw_layer
            if not collector.layer_allowed(eff_layer):
                continue
            color = _scene_color(item, layer_colors, parent_color)
            wx, wy = transform_pt(mat, float(item.get("x", 0.0) or 0.0), float(item.get("y", 0.0) or 0.0))
            h = float(item.get("height", 0.0) or 0.0) * mat_scale_estimate(mat)
            rot = transform_angle(mat, float(item.get("rotation", 0.0) or 0.0))
            item_kind = str(item.get("kind") or kind).upper()
            collector.add_text(item.get("text", ""), wx, wy, h, rot, eff_layer, color, kind=item_kind)

    for ins in container.get("inserts") or []:
        if not isinstance(ins, dict):
            continue
        bname = str(ins.get("name") or "")
        if not bname or bname in visited_blocks:
            continue
        if depth >= MAX_INSERT_DEPTH:
            collector.warnings.append(f"INSERT depth limit ({MAX_INSERT_DEPTH}) reached for block '{bname}'.")
            continue
        bdef = block_defs.get(bname)
        if not isinstance(bdef, dict):
            continue
        raw_layer = str(ins.get("layer") or "0")
        eff_layer = parent_layer if raw_layer == "0" and depth > 0 else raw_layer
        color = _scene_color(ins, layer_colors, parent_color)
        pos = ins.get("point") or ins.get("position")
        if isinstance(pos, dict):
            ix, iy = float(pos.get("x", ins.get("x", 0.0))), float(pos.get("y", ins.get("y", 0.0)))
        elif isinstance(pos, (list, tuple)) and len(pos) >= 2:
            ix, iy = float(pos[0]), float(pos[1])
        else:
            ix, iy = float(ins.get("x", 0.0) or 0.0), float(ins.get("y", 0.0) or 0.0)
        sx = float(ins.get("scaleX", 1.0) if ins.get("scaleX") is not None else 1.0)
        sy = float(ins.get("scaleY", 1.0) if ins.get("scaleY") is not None else 1.0)
        rot = float(ins.get("rotation", 0.0) or 0.0)
        bp = bdef.get("basePoint") or [0.0, 0.0]
        bx, by = (float(bp[0]), float(bp[1])) if isinstance(bp, (list, tuple)) and len(bp) >= 2 else (0.0, 0.0)
        local_mat = make_insert_matrix(ix, iy, sx, sy, rot, bx, by)
        next_mat = mat_mul(mat, local_mat)
        _walk_scene_container(
            bdef,
            block_defs,
            layer_colors,
            collector,
            next_mat,
            depth + 1,
            eff_layer,
            color,
            visited_blocks + (bname,),
        )


def load_from_scene_json(scene_path: str, layer_filter: Optional[set]) -> Tuple[RenderCollector, Dict[str, Any]]:
    with open(scene_path, "r", encoding="utf-8") as fh:
        scene = json.load(fh)
    collector = RenderCollector(layer_filter=layer_filter)
    layer_colors: Dict[str, str] = {}
    for layer in scene.get("layers") or []:
        if not isinstance(layer, dict):
            continue
        name = str(layer.get("name") or "0").lower()
        tc = true_color_to_hex(layer.get("trueColor"))
        layer_colors[name] = tc or aci_to_hex(layer.get("color"))

    block_defs = scene.get("blockDefinitions") or {}
    _walk_scene_container(scene, block_defs, layer_colors, collector, IDENTITY, 0, "0", None, ())

    header = scene.get("header") or {}
    insunits = header.get("insunits")
    unit_label = header.get("units") or UNITS_MAP.get(int(insunits or 0), "unitless")
    meta = {
        "inputKind": "scene-json",
        "acadVersion": scene.get("acadVersion") or header.get("acadVersion"),
        "unit": unit_label,
    }
    return collector, meta


def _region_points(raw_pts: Any) -> List[Tuple[float, float]]:
    if not isinstance(raw_pts, list) or not raw_pts:
        return []
    verts: List[Tuple[float, float, float]] = []
    has_bulge = False
    for p in raw_pts:
        if isinstance(p, dict):
            b = float(p.get("bulge", 0.0) or 0.0)
            if abs(b) > 1e-9:
                has_bulge = True
            verts.append((float(p.get("x", 0.0)), float(p.get("y", 0.0)), b))
        elif isinstance(p, (list, tuple)) and len(p) >= 2:
            b = float(p[2]) if len(p) >= 3 else 0.0
            if abs(b) > 1e-9:
                has_bulge = True
            verts.append((float(p[0]), float(p[1]), b))
    if has_bulge:
        pts = sample_polyline_vertices(verts, closed=True)
    else:
        pts = [(v[0], v[1]) for v in verts]
    if len(pts) >= 3 and pts[0] != pts[-1]:
        pts.append(pts[0])
    return pts


def _make_compound_path(outer: List[Tuple[float, float]], holes: List[List[Tuple[float, float]]]) -> MplPath:
    verts: List[Tuple[float, float]] = []
    codes: List[int] = []
    for ring in [outer] + holes:
        if len(ring) < 3:
            continue
        r = list(ring)
        if r[0] != r[-1]:
            r.append(r[0])
        verts.append(r[0])
        codes.append(MplPath.MOVETO)
        for pt in r[1:-1]:
            verts.append(pt)
            codes.append(MplPath.LINETO)
        verts.append(r[0])
        codes.append(MplPath.CLOSEPOLY)
    return MplPath(verts, codes)


def render(args: argparse.Namespace) -> Dict[str, Any]:
    font_used, font_warnings = configure_cjk_font()
    layer_filter = parse_layers_arg(args.layers)
    crop_bbox = parse_bbox_arg(args.bbox)
    queries = parse_queries_arg(args.queries)
    markers = parse_markers_arg(args.markers)

    if args.input:
        collector, meta = load_from_dxf(args.input, layer_filter)
    elif args.scene_json:
        collector, meta = load_from_scene_json(args.scene_json, layer_filter)
    else:
        raise ValueError("Either --input <file.dxf> or --scene-json <file.json> is required")

    warnings = list(font_warnings) + list(collector.warnings)

    # Determine world bounding box
    if crop_bbox is not None:
        world_bbox = crop_bbox
    elif collector.bounds is not None:
        bx1, by1, bx2, by2 = collector.bounds
        dx = max(bx2 - bx1, 1.0)
        dy = max(by2 - by1, 1.0)
        pad_x = dx * 0.04
        pad_y = dy * 0.04
        world_bbox = (bx1 - pad_x, by1 - pad_y, bx2 + pad_x, by2 + pad_y)
    else:
        world_bbox = (0.0, 0.0, 100.0, 100.0)
        warnings.append("No drawable geometry found; rendered empty canvas.")

    wx1, wy1, wx2, wy2 = world_bbox
    if abs(wx2 - wx1) < 1e-6:
        wx1 -= 5.0
        wx2 += 5.0
    if abs(wy2 - wy1) < 1e-6:
        wy1 -= 5.0
        wy2 += 5.0
    world_bbox = (wx1, wy1, wx2, wy2)

    # Match queries against all collected texts (case-insensitive substring)
    matched_queries: List[Dict[str, Any]] = []
    for q in queries:
        ql = q.lower()
        for t in collector.texts:
            if ql in t["text"].lower():
                matched_queries.append(
                    {
                        "query": q,
                        "text": t["text"],
                        "layer": t["layer"],
                        "x": round(t["x"], 4),
                        "y": round(t["y"], 4),
                    }
                )

    dpi = max(72, int(args.dpi))
    fig_w = max(4.0, float(args.width) / float(dpi))
    fig_h = max(3.0, float(args.height) / float(dpi))

    fig, ax = plt.subplots(figsize=(fig_w, fig_h), dpi=dpi, facecolor="#ffffff")
    ax.set_facecolor("#ffffff")
    ax.set_aspect("equal", adjustable="box")
    ax.set_xlim(wx1, wx2)
    ax.set_ylim(wy1, wy2)

    # Draw HATCH fills first (subtle translucent layer)
    for loops, color in collector.hatches:
        if crop_bbox is not None:
            flat = [p for lp in loops for p in lp]
            hb = bbox_from_points(flat)
            if hb and not bbox_intersects(hb, world_bbox):
                continue
        outer = loops[0]
        holes = loops[1:] if len(loops) > 1 else []
        try:
            path_obj = _make_compound_path(outer, holes)
            patch = mpatches.PathPatch(
                path_obj,
                facecolor=color,
                edgecolor=color,
                alpha=0.14,
                linewidth=0.45,
                zorder=1,
            )
            ax.add_patch(patch)
        except Exception:
            pass

    # Filter line segments outside crop bbox
    draw_segs: List[List[Tuple[float, float]]] = []
    draw_colors: List[str] = []
    draw_widths: List[float] = []
    for seg, col, lw in zip(collector.segments, collector.segment_colors, collector.segment_widths):
        if crop_bbox is not None:
            sb = bbox_from_points(seg)
            if sb and not bbox_intersects(sb, world_bbox):
                continue
        draw_segs.append(seg)
        draw_colors.append(col)
        draw_widths.append(lw)

    if draw_segs:
        lc = LineCollection(draw_segs, colors=draw_colors, linewidths=draw_widths, capstyle="round", joinstyle="round", zorder=2)
        ax.add_collection(lc)

    # Render texts inside viewport
    span_x = wx2 - wx1
    span_y = wy2 - wy1
    max_span = max(span_x, span_y)
    for t in collector.texts:
        tx, ty = t["x"], t["y"]
        if not (wx1 - span_x * 0.05 <= tx <= wx2 + span_x * 0.05 and wy1 - span_y * 0.05 <= ty <= wy2 + span_y * 0.05):
            continue
        raw_h = t["height"]
        if raw_h > 0:
            # Convert world text height to approximate points capped reasonably
            pts_h = (raw_h / max_span) * (fig_h * 72.0) * 0.95
            fontsize = max(5.5, min(14.0, pts_h))
        else:
            fontsize = 7.0
        ax.text(
            tx,
            ty,
            t["text"],
            color=t["color"],
            fontsize=fontsize,
            rotation=t["rotation"],
            rotation_mode="anchor",
            ha="left",
            va="bottom",
            zorder=4,
            clip_on=True,
        )

    # Highlight regions overlay
    highlight_count = 0
    if args.highlight:
        with open(args.highlight, "r", encoding="utf-8") as fh:
            regions = json.load(fh)
        if isinstance(regions, dict):
            regions = regions.get("regions") or [regions]
        if isinstance(regions, list):
            for idx, reg in enumerate(regions):
                if not isinstance(reg, dict):
                    continue
                outer = _region_points(reg.get("points"))
                if len(outer) < 3:
                    continue
                holes_raw = reg.get("holes") or []
                holes = [_region_points(h) for h in holes_raw]
                holes = [h for h in holes if len(h) >= 3]
                color = str(reg.get("color") or HIGHLIGHT_PALETTE[idx % len(HIGHLIGHT_PALETTE)])
                path_obj = _make_compound_path(outer, holes)
                fill_patch = mpatches.PathPatch(
                    path_obj,
                    facecolor=color,
                    edgecolor=color,
                    alpha=0.28,
                    linewidth=2.2,
                    zorder=5,
                )
                ax.add_patch(fill_patch)
                highlight_count += 1

                # Centroid / label placement
                core = outer[:-1] if outer[0] == outer[-1] else outer
                cx = sum(p[0] for p in core) / len(core)
                cy = sum(p[1] for p in core) / len(core)
                label_parts = []
                if reg.get("label"):
                    label_parts.append(str(reg["label"]))
                if reg.get("areaText"):
                    label_parts.append(str(reg["areaText"]))
                if label_parts:
                    ax.text(
                        cx,
                        cy,
                        "\n".join(label_parts),
                        color="#111111",
                        fontsize=8.5,
                        fontweight="bold",
                        ha="center",
                        va="center",
                        bbox={"boxstyle": "round,pad=0.25", "facecolor": "#ffffff", "edgecolor": color, "alpha": 0.9, "linewidth": 1.2},
                        zorder=7,
                    )

    # Query match markers (red box + crosshair + numbered badge)
    cross_r = max_span * 0.014
    for idx, hit in enumerate(matched_queries, start=1):
        hx, hy = hit["x"], hit["y"]
        rect = mpatches.Rectangle(
            (hx - cross_r, hy - cross_r),
            cross_r * 2.0,
            cross_r * 2.0,
            fill=False,
            edgecolor="#d32f2f",
            linewidth=1.8,
            zorder=8,
        )
        ax.add_patch(rect)
        ax.plot([hx - cross_r * 1.4, hx + cross_r * 1.4], [hy, hy], color="#d32f2f", linewidth=1.2, zorder=8)
        ax.plot([hx, hx], [hy - cross_r * 1.4, hy + cross_r * 1.4], color="#d32f2f", linewidth=1.2, zorder=8)
        badge = f"Q{idx}: {hit['query']}"
        ax.annotate(
            badge,
            xy=(hx, hy),
            xytext=(8, 8),
            textcoords="offset points",
            fontsize=7.5,
            fontweight="bold",
            color="#ffffff",
            bbox={"boxstyle": "round,pad=0.2", "facecolor": "#d32f2f", "edgecolor": "none", "alpha": 0.92},
            zorder=9,
        )

    # Custom point markers
    for mx, my, label in markers:
        ax.plot([mx - cross_r, mx + cross_r], [my, my], color="#1565c0", linewidth=1.4, zorder=8)
        ax.plot([mx, mx], [my - cross_r, my + cross_r], color="#1565c0", linewidth=1.4, zorder=8)
        ax.scatter([mx], [my], s=26, facecolors="none", edgecolors="#1565c0", linewidths=1.4, zorder=8)
        if label:
            ax.annotate(
                label,
                xy=(mx, my),
                xytext=(6, -12),
                textcoords="offset points",
                fontsize=7.5,
                color="#0d47a1",
                bbox={"boxstyle": "round,pad=0.18", "facecolor": "#e3f2fd", "edgecolor": "#1565c0", "alpha": 0.92},
                zorder=9,
            )

    # Grid & world coordinate ticks
    if args.grid:
        ax.minorticks_on()
        ax.grid(which="major", color="#cfd8dc", linestyle="-", linewidth=0.65, alpha=0.85, zorder=0)
        ax.grid(which="minor", color="#eceff1", linestyle=":", linewidth=0.45, alpha=0.75, zorder=0)
        ax.tick_params(axis="both", which="major", labelsize=8, colors="#37474f")
        ax.set_xlabel(f"X ({meta['unit']})", fontsize=9, color="#263238")
        ax.set_ylabel(f"Y ({meta['unit']})", fontsize=9, color="#263238")
    else:
        ax.set_xticks([])
        ax.set_yticks([])

    for spine in ax.spines.values():
        spine.set_edgecolor("#90a4ae")
        spine.set_linewidth(0.8)

    title_parts = [
        f"CAD Render [{meta['inputKind'].upper()}]",
        f"BBox: [{wx1:.2f}, {wy1:.2f}] -> [{wx2:.2f}, {wy2:.2f}] ({meta['unit']})",
        f"Span: {span_x:.2f} x {span_y:.2f}",
    ]
    if meta.get("acadVersion"):
        title_parts.append(str(meta["acadVersion"]))
    if args.layers:
        title_parts.append(f"Layers: {args.layers}")
    ax.set_title(" | ".join(title_parts), fontsize=9.5, color="#1f2328", pad=10, loc="left")

    out_path = os.path.abspath(args.out)
    out_dir = os.path.dirname(out_path)
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)

    fig.tight_layout(pad=1.0)
    fig.savefig(out_path, format="png", dpi=dpi, facecolor="#ffffff")
    plt.close(fig)

    with Image.open(out_path) as im:
        width_px, height_px = im.size

    return {
        "ok": True,
        "outPath": out_path,
        "inputKind": meta["inputKind"],
        "widthPx": width_px,
        "heightPx": height_px,
        "worldBbox": {
            "minX": round(wx1, 4),
            "minY": round(wy1, 4),
            "maxX": round(wx2, 4),
            "maxY": round(wy2, 4),
        },
        "entityCounts": collector.entity_counts,
        "matchedQueries": matched_queries,
        "highlightCount": highlight_count,
        "fontUsed": font_used,
        "warnings": warnings,
    }


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="High-fidelity CAD renderer (DXF/DWG scene JSON -> PNG)")
    p.add_argument("--input", help="Input DXF file path")
    p.add_argument("--scene-json", dest="scene_json", help="Input DWG decoded scene JSON file path")
    p.add_argument("--out", required=True, help="Output PNG file path")
    p.add_argument("--bbox", help="Crop/zoom world bbox: x1,y1,x2,y2")
    p.add_argument("--layers", help="Comma-separated layer filter (case-insensitive)")
    p.add_argument("--queries", help="Comma-separated text queries to highlight")
    p.add_argument("--markers", help="Custom markers: x,y:label;x2,y2:label2")
    p.add_argument("--highlight", help="Path to regions.json overlay file")
    p.add_argument("--dpi", type=int, default=200, help="Output PNG DPI (default: 200)")
    p.add_argument("--width", type=int, default=1800, help="Target image width in px (default: 1800)")
    p.add_argument("--height", type=int, default=1200, help="Target image height in px (default: 1200)")
    p.add_argument("--grid", dest="grid", action="store_true", default=True, help="Show world coordinate grid (default)")
    p.add_argument("--no-grid", dest="grid", action="store_false", help="Disable world coordinate grid")
    return p


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    try:
        result = render(args)
        sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
        return 0
    except Exception as exc:
        err = {
            "ok": False,
            "error": "RENDER_FAILED",
            "message": str(exc),
        }
        sys.stdout.write(json.dumps(err, ensure_ascii=False) + "\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
