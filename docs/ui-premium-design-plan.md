# Super Agent 控制台 · 高级感与质感提升方案

> 版本：v1（2026-12-15） · 范围：`apps/web` 全部界面（含 Electron 桌面壳的标题栏衔接）
> 性质：**设计方案，不含代码改动**。所有结论均基于当前截图与源码审计（`styles.css` 4022 行、`refresh.css` 603 行、组件 CSS 3 个）。

---

## 0. 一句话结论

当前界面"暗色 + 低饱和"的方向是对的，缺少高级感不是配色问题，而是 **字体体系失控、层级（elevation）缺失、尺寸/圆角/间距没有刻度、空状态与细节未完成** 四类工程性问题叠加。解决路径是：**先建立 Design Token 刻度 → 再按组件逐个收敛 → 最后加入材质与动效细节**。

---

## 1. 现状诊断（附数据证据）

### 1.1 等宽字体泛滥 —— "像终端日志，不像产品"（影响最大）

- `styles.css` 中 `font-mono` 出现 **53 处**，覆盖了本不该用等宽的位置：
  - `.section-label`（L359：项目 / OPERATORS 分组标题，且 `uppercase + letter-spacing 0.08em`）
  - `.op-row-2`（L375：侧栏 Operator 第二行）、`.op-row-3`（L3039：模型名）
  - `.composer-hint`（L910："继承权限：全自动 · Enter 发送 · Shift+Enter 换行"）
  - `.rp-section-head`（L1114："可用节点 (2)""变更文件 (0)"）、`.rp-node-row2`、`.rp-node-slot`
  - `.node-name`、`.kpi-label`、`.kpi-val`、`.meter-top`、`.model-table th`、`.chat-empty-suggestion-arrow` 等
- 致命细节：`--font-mono` 栈（JetBrains Mono → … → Consolas）**不含中文字形**，中文会回落到系统默认字体并按等宽度量排布，于是出现截图里"继承权限：全自动""可用节点 (2)"那种松散、发虚、字距怪异的中文。
- 项目**未内置任何字体文件**（无 woff2/ttf），JetBrains Mono / Inter 在大多数 Windows 机器上并不存在，实际渲染的是 Consolas + Segoe UI + 微软雅黑的拼盘，不同元素字形风格不统一。

### 1.2 字号与字重没有刻度 —— 层级混乱

- 全站出现 **21 种字号**：`8.5 / 9 / 9.5 / 10 / 10.5 / 11 / 11.5 / 12 / 12.5 / 13 / 13.5 / 14 / 14.5 / 15 / 15.5 / 16 / 16.5 / 17 / 18 / 19 / 20px`。其中 10.5、11.5、12.5 三个"半号"合计 116 次。相邻 0.5px 的差异肉眼无法区分，却破坏了节奏。
- 字重同时使用 `500 / 600 / 650 / 700`，`700` 共 14 处。中文在暗底上用 700 会"糊成一团"（截图中"ui优化""鹈鹕助理""有什么可以帮你推进？"）。`650` 在 Windows 的微软雅黑上会被取整为 Bold，等同 700。
- 结果：整个界面实际只有"粗白字"和"细灰字"两档，缺少中间层级。

### 1.3 Elevation（空间层级）缺失 —— 所有区域糊成一片

- 背景色阶：`canvas #0a0a0d / sidebar #101115 / elevated #15161b / hover #1b1c22 / active #22232a`，相邻层亮度差仅 2–4%，且 `styles.css` 与 `refresh.css` 各定义一套（`#09090b` vs `#0a0a0d`），存在覆盖层叠加的历史包袱。
- 边框 `rgba(255,255,255,.06/.09)` 太弱，又没有阴影或顶部高光配合，导致侧栏、主面板、右栏、卡片、浮层之间"谁在谁上面"无法感知。
- 全站 **81 种独立 hex 色值**、**61 处 box-shadow** 各写各的，没有统一的阴影刻度。

### 1.4 圆角、间距无刻度

- 圆角出现 **16 种**：`1 / 2 / 3 / 4 / 5 / 6 / 7 / 8 / 9 / 10 / 12 / 14 / 16 / 18 / 99 / 999px`。同屏内 chip=7、卡片=9、hover 卡=10、composer=18、建议按钮=12，视觉上不成体系。
- 间距多为"凑出来的"（`7px 8px 7px 12px`、`5px 10px`、`9px 11px`），截图中左栏"项目""OPERATORS"首字被裁、右栏标题与内容间距不一致都是表现。

### 1.5 侧栏信息密度与语义问题

- Operator 行为 **3 行结构**（标题 / 引擎徽章+节点 / 模型），与 `docs/ui-guidelines.md §5` 要求的"合并为一行 `模型 · 节点`"相违背；每行 ~90px 高，一屏只能看到 7 条。
- `CX / CC / AG` 是方框等宽字母徽章，信息可读性差、视觉噪声大。
- 项目项按 §6 的"6% 彩色底 + 选中 13% 底 + 32% 彩色描边"实现后，`industrial-ontology-v2` 呈现脏棕色块，与整体冷静基调冲突。
- Commander 前的红点在无告警时也很刺眼，语义不明。

### 1.6 空状态与输入区"未完成感"

- 空状态：Logo + 一行粗标题 + 3 个灰框，下方到输入框之间留出约 40% 屏高的纯黑空白。
- Composer 聚焦时使用 `#38bdf8` 蓝色描边 + 光晕，是全屏唯一的高饱和色块，抢走视觉焦点。
- 输入框底部提示文字（等宽、灰）+ Effort 选择 + 权限文字挤在一行，像调试信息。

### 1.7 窗口外壳衔接

- Windows 下 `titleBarOverlay` 高度 36px，但右栏标题"功能"位于 0–36px 区域内，与最小化/最大化/关闭按钮重叠；左侧品牌栏 52px、主区顶栏 52px、右栏顶部 ~30px，三栏顶部基线不齐。

### 1.8 CSS 架构债

- `styles.css`（4022 行）+ `refresh.css`（最后加载的"覆盖层"）+ 组件 CSS，同一选择器被多处重写（如 `.section-label`、`.op-row-2`、`.chip`），任何微调都需要追三处，这是质感难以收敛的根因之一。

---

## 2. 设计原则（目标气质）

参考对象的共性（Linear、Raycast、Vercel Dashboard、Arc、Claude Desktop）：

1. **克制的单一强调色**：大面积中性灰阶，强调色只出现在"当前选中 / 主操作 / 状态"三处。
2. **清晰的空间层级**：3 个明确的表面层（底 / 面板 / 浮层），每升一层：更亮一点 + 边框更清晰一点 + 阴影更深一点 + 顶部 1px 内高光。
3. **严格的刻度**：字号 6 档、字重 3 档、间距 4px 网格、圆角 4 档、阴影 3 档、动效 3 档。
4. **文字为主、装饰为辅**：等宽字体只服务于"需要复制或对齐的机器标识"。
5. **细节有回应**：每一个可交互元素都有 hover / active / focus / disabled 四态，过渡 120–200ms。
6. **材质感**：极轻的噪点纹理、内高光、柔和径向渐变，制造"屏幕下有物体"的感觉，而不是纯平色块。

---

## 3. Design Token 体系（核心）

> 实施时统一收敛到一个 `tokens.css`（或 `styles.css` 顶部唯一的 `:root`），`refresh.css` 中重复定义的变量全部删除。下列数值为推荐值，可在评审时微调，但**刻度数量不可增加**。

### 3.1 颜色 · 表面层（Surface）

| Token | 值 | 用途 |
| --- | --- | --- |
| `--surface-0` | `#09090B` | 应用底色（窗口背景、侧栏所在层） |
| `--surface-1` | `#111114` | 主面板（聊天区、右栏卡片容器） |
| `--surface-2` | `#18181C` | 卡片、输入框、Composer |
| `--surface-3` | `#1F1F24` | 浮层（hover card、下拉菜单、tooltip、modal） |
| `--surface-hover` | `rgba(255,255,255,0.04)` | 行 hover（叠加式，适配任意底色） |
| `--surface-active` | `rgba(255,255,255,0.07)` | 行选中 |
| `--surface-pressed` | `rgba(255,255,255,0.10)` | 按下 |

> 关键改变：hover/active 由"实色"改为"白色叠加"，避免不同底色上 hover 色不一致。

### 3.2 颜色 · 边框与高光

| Token | 值 | 用途 |
| --- | --- | --- |
| `--line-subtle` | `rgba(255,255,255,0.06)` | 区块内分隔线 |
| `--line-default` | `rgba(255,255,255,0.09)` | 卡片/输入框边框 |
| `--line-strong` | `rgba(255,255,255,0.14)` | hover 边框、浮层边框 |
| `--line-focus` | `rgba(255,255,255,0.22)` | 输入聚焦边框（中性，不用蓝） |
| `--highlight-top` | `inset 0 1px 0 rgba(255,255,255,0.04)` | 所有 surface-2/3 元素的顶部内高光 |

### 3.3 颜色 · 文字

| Token | 值 | 对比度（on #111114） | 用途 |
| --- | --- | --- | --- |
| `--text-1` | `#EDEDF0` | ≈ 16:1 | 标题、正文、选中项 |
| `--text-2` | `#A1A1AA` | ≈ 7.5:1 | 次要正文、列表默认态 |
| `--text-3` | `#71717A` | ≈ 4.3:1 | 元信息、标签、占位符 |
| `--text-4` | `#52525B` | — | 禁用态、装饰性分隔符 `·` |

> 不使用纯白 `#FFFFFF` 和 `#F4F4F5`，略降亮度可显著减少暗底上的"刺眼/发糊"。

### 3.4 颜色 · 强调与状态

| Token | 值 | 说明 |
| --- | --- | --- |
| `--accent` | `#8AB4F8`（建议，替代 `#38BDF8`） | 降低饱和度的雾蓝，与鹈鹕 Logo 蓝色呼应 |
| `--accent-soft` | `rgba(138,180,248,0.12)` | 选中底、开关轨道弱态 |
| `--brand` | `#F59E5B` | 鹈鹕喙橙，**仅**用于 Logo 周边与极少量品牌点缀 |
| `--ok` | `#4ADE80` → 实际用 `#3FB27F` | 状态点：在线/完成 |
| `--warn` | `#E0A54B` | 待审批 |
| `--danger` | `#E5484D` | 失败/离线 |
| `--info` | `#6E9BEF` | 运行中 |

- 状态点统一 6px + 同色 `0 0 0 3px rgba(color,.14)` 光环；**空闲/待命不使用颜色点**，改用 `--text-4` 空心圆环，避免整列绿点造成噪声。
- 项目 6 色（§6 规范）保留色相，但统一降为 **"仅 6px 色点"** 使用，不再铺底色与彩色描边（见 §5.2）。

### 3.5 字体

```text
--font-sans: "Inter Variable", "Inter", -apple-system, BlinkMacSystemFont,
             "Segoe UI Variable Text", "Segoe UI",
             "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif;
--font-mono: "JetBrains Mono Variable", "JetBrains Mono", "Cascadia Mono",
             ui-monospace, SFMono-Regular, Menlo, Consolas,
             "PingFang SC", "Microsoft YaHei UI", monospace;   /* 末尾补中文回落 */
```

- **内置 Inter Variable（拉丁子集，woff2 ≈ 110KB）与 JetBrains Mono Variable（≈ 90KB）**，放入 `apps/web/public/fonts/`，`font-display: swap`。桌面端离线可用，跨机器字形一致——这是"质感统一"的基础。
- 中文优先 `Microsoft YaHei UI`（比 YaHei 字距更紧凑，专为 UI 设计）。
- 全局开启：`-webkit-font-smoothing: antialiased; text-rendering: optimizeLegibility;`
- Inter 特性：`font-feature-settings: "cv11", "ss01", "ss03";`（单层 a、更圆润的数字）。
- 所有数字指标（CPU、内存、计数、时间）使用 `font-variant-numeric: tabular-nums;` **配合 sans 字体**，而不是改用等宽字体。

### 3.6 字号与字重刻度（6 档 × 3 重）

| Token | 字号 / 行高 | 字重 | 用途 |
| --- | --- | --- | --- |
| `--fs-display` | 20 / 28 | 600 | 空状态主标题、设置页标题 |
| `--fs-title` | 15 / 22 | 600 | 顶栏会话标题、弹窗标题 |
| `--fs-body` | 14 / 22 | 400 | 聊天正文、输入框 |
| `--fs-ui` | 13 / 20 | 400 / 500 | 列表项标题、按钮、表单 |
| `--fs-meta` | 12 / 18 | 400 | 元信息、chip、提示 |
| `--fs-micro` | 11 / 16 | 500 | 分组标签、徽章、计数 |

- 字重仅允许 **400 / 500 / 600**，删除 650 / 700（品牌名可例外 600）。
- 中文标题一律 **≤ 600**；列表选中态由颜色（`--text-2 → --text-1`）表达，**不再加粗**，避免选中时文字宽度跳动。
- 拉丁大写标签：`letter-spacing: 0.04em`；**中文标签禁止 uppercase 与字距**。
- 删除全部 `x.5px` 字号。

### 3.7 间距（4px 网格）

`--sp-1: 4px` · `--sp-2: 8px` · `--sp-3: 12px` · `--sp-4: 16px` · `--sp-5: 20px` · `--sp-6: 24px` · `--sp-8: 32px` · `--sp-12: 48px`

- 侧栏左右内边距统一 `12px`，列表项内边距 `8px 10px`。
- 面板内容区内边距 `16px`；区块之间 `24px`；区块标题与内容 `8px`。

### 3.8 圆角（4 档）

| Token | 值 | 用途 |
| --- | --- | --- |
| `--r-sm` | 6px | chip、徽章、小按钮、输入框内小控件 |
| `--r-md` | 8px | 列表行、按钮、下拉、输入框 |
| `--r-lg` | 12px | 卡片、hover card、Composer、建议卡片 |
| `--r-xl` | 16px | 主面板、Modal、设置面板 |
| `--r-full` | 999px | 状态胶囊、头像、圆形按钮 |

> 规则：**嵌套圆角 = 外层圆角 − 内边距**（如 16px 面板内 8px padding 的子元素用 8px），这是"精致感"最容易被忽视的细节。

### 3.9 阴影 / Elevation（3 档）

```text
--elev-1: inset 0 1px 0 rgba(255,255,255,0.03), 0 1px 2px rgba(0,0,0,0.30);
--elev-2: inset 0 1px 0 rgba(255,255,255,0.04), 0 4px 12px rgba(0,0,0,0.35),
          0 1px 3px rgba(0,0,0,0.30);
--elev-3: inset 0 1px 0 rgba(255,255,255,0.05), 0 16px 48px rgba(0,0,0,0.55),
          0 4px 12px rgba(0,0,0,0.35), 0 0 0 1px rgba(255,255,255,0.08);
```

| 层 | 表面 | 边框 | 阴影 | 元素 |
| --- | --- | --- | --- | --- |
| L0 | surface-0 | 无 | 无 | 窗口、侧栏 |
| L1 | surface-1 | line-subtle | elev-1 | 主面板、右栏 |
| L2 | surface-2 | line-default | elev-2 | 卡片、Composer、节点卡 |
| L3 | surface-3 | line-strong | elev-3 | Hover card、下拉、Modal、Toast |

### 3.10 动效

| Token | 值 | 用途 |
| --- | --- | --- |
| `--dur-fast` | 120ms | hover 颜色、边框 |
| `--dur-base` | 180ms | 展开、选中条、按钮按压 |
| `--dur-slow` | 260ms | 浮层/弹窗进出场 |
| `--ease-out` | `cubic-bezier(0.22, 1, 0.36, 1)` | 进入 |
| `--ease-in` | `cubic-bezier(0.4, 0, 1, 1)` | 退出（退出比进入快 30%） |

- 浮层进场：`opacity 0→1 + translateY(4px)→0 + scale(.98)→1`；退场 120ms。
- 列表选中指示条：使用单个绝对定位元素做位置过渡（FLIP），而不是每项各自出现。
- 保留现有 `prefers-reduced-motion` 降级。

### 3.11 材质（质感的"最后 10%"）

1. **噪点纹理**：在 `surface-0` 上叠加一层 2–3% 不透明度的 SVG `feTurbulence` 噪点（data URI，约 1KB，`pointer-events:none; position:fixed`），消除大面积纯黑的"塑料感"与色带（banding）。
2. **主面板顶部光晕**：保留现有 `radial-gradient`，将强调色改为中性白 `rgba(255,255,255,0.025)`，范围收窄至面板上沿 200px。
3. **内高光**：所有 L2/L3 元素统一使用 `--highlight-top`，营造"玻璃边缘受光"感。
4. **毛玻璃**：仅用于 L3 浮层与吸顶栏（`backdrop-filter: blur(16px) saturate(140%)` + 背景 85% 不透明），不滥用。

---

## 4. 等宽字体使用白名单

**仅以下内容允许 `--font-mono`：**

| 允许 | 示例 |
| --- | --- |
| 代码块、行内代码、Diff 行 | `.md-code-block`、`.diff-lines` |
| 命令预览、终端输出 | `.cmd-preview`、`.tool-content` |
| Git 分支名 | `sa/op-289-uou-ui`、`dev` |
| 可复制的 ID | `op-289-uou` |
| 文件路径 | `.rp-file-row` 中的路径部分 |

**必须改回 sans 的（逐项）：**

| 选择器（styles.css 行号） | 当前 | 改为 |
| --- | --- | --- |
| `.section-label` (L359) | mono + uppercase + 0.08em | sans `--fs-micro` 500 `--text-3`，无 uppercase |
| `.op-row-2` (L375) / `.op-row-3` (L3039) | mono | sans `--fs-meta` `--text-3`，合并为一行 |
| `.composer-hint` (L910) | mono | sans `--fs-micro` `--text-4` |
| `.rp-section-head` (L1114) | mono | sans `--fs-micro` 500 |
| `.rp-node-row2` / `.rp-node-slot` (L1135–1137) | mono | sans + `tabular-nums` |
| `.rp-branch-heading` (L1093) | mono | sans（分支名本身保留 mono） |
| `.kpi-label` / `.kpi-val` (L1146–1147) | mono | sans + `tabular-nums` |
| `.node-name` (L1153) | mono 14.5 | sans 13 / 500（节点名是名称不是代码） |
| `.meter-top` (L1156) | mono | sans + `tabular-nums` |
| `.model-table th` (L1173) | mono uppercase | sans `--fs-micro` 500 |
| `.chat-empty-suggestion-arrow` (L3842) | mono `→` | 改为 SVG 箭头图标 |
| `.chip.mono` / `.chip-select-trigger.mono` | mono | 模型名用 sans；仅 ID chip 保留 mono |
| `.approval-link` (L819) | mono | sans 500 |

> 预计将 mono 使用从 53 处降至 ~15 处。

---

## 5. 组件级改造规格

### 5.1 全局布局与窗口外壳

- **三栏顶部基线统一为 48px**：侧栏品牌栏、主区顶栏、右栏标题栏同高；`titleBarOverlay.height` 由 36 调为 48，与顶栏同高，overlay 颜色取 `surface-0`，按钮区域右侧预留 `138px` 安全区（右栏标题栏 `padding-right` 避让）。
- 侧栏直接坐落在 `surface-0` 上（不再单独 `#101115`），主面板与右栏作为 L1 浮起：`margin: 8px; border-radius: 16px; border: 1px solid var(--line-subtle); box-shadow: var(--elev-1)`。右栏与主面板之间 8px 间隙，形成"两块面板放在桌面上"的结构感。
- 栏宽：侧栏 276px（遵循规范），右栏 300px，主区自适应；1280px 以下右栏折叠（保留现有断点）。

### 5.2 侧栏 · 品牌区

- 高 48px，左右 `12px`。品牌 Logo 20px + "Super Agent" `--fs-ui` 600 `--text-1`。
- 语言切换 `中 | EN`：改为 24px 高分段控件，未选中 `--text-3`，选中 `surface-active` + `--text-1`，无外边框。
- 设置按钮：28px 方形 ghost 图标按钮，图标 16px stroke 1.5。
- **"鹈鹕助理"吉祥物行**：当前占用 60px 高且字体粗重。建议：缩为 40px 高的"全局助手"入口行（24px 头像 + `--fs-ui` 500 文本 + 右侧 `⌘K` 快捷键提示），与下方列表同一视觉语言。

### 5.3 侧栏 · 项目区

- 分组标题："项目" + 右侧计数 `2`（`--fs-micro`，`surface-active` 圆角胶囊 18px 高）+ hover 时出现的 `+` 按钮（平时 opacity 0）。
- 项目行：高 32px，`padding: 0 10px`，`--r-md`。
  - 左侧 **6px 项目色圆点**（替代 2px 色条 + 彩色底）。
  - 未选中：透明底，`--text-2`。
  - Hover：`surface-hover`，`--text-1`。
  - 选中：`surface-active` + `--text-1` + 500 字重；**不加彩色描边、不加彩色底**。
- 需同步修订 `docs/ui-guidelines.md §6`（见 §8）。

### 5.4 侧栏 · Commander 区

- 改为单行卡片：`surface-2` + `--r-lg` + `--elev-1`，内容：Commander 图标（指挥官徽记 16px）+ "Commander" `--fs-ui` 500 + 右侧模型名 `--fs-meta --text-3`（sans，ellipsis）。
- 状态点仅在"运行中/异常"时显示对应颜色；空闲不显示红点。

### 5.5 侧栏 · Operator 列表（重点）

**结构由 3 行改为 2 行，单行高 48px（当前约 90px），一屏可见数量从 7 条提升到约 14 条。**

```
┌──────────────────────────────────────────────┐
│ ●  ui优化                              2m    │  ← --fs-ui 400 --text-2 / 右侧相对时间 --fs-micro --text-4
│    ◇ Antigravity · local-asus · opus-5.5     │  ← --fs-meta --text-3，sans，单行 ellipsis
└──────────────────────────────────────────────┘
```

- 第 1 行：状态点（6px）+ 标题（单行 ellipsis，`title` 提示全文）+ 右侧相对时间或状态胶囊（运行中显示细线进度 spinner）。
- 第 2 行：引擎图标（12px 单色 SVG，替代 `CX/CC/AG` 方框字母）+ `引擎 · 节点 · 模型短名`，用 `·`（`--text-4`）分隔。模型名去掉日期/重复前缀，如 `claude-opus-5-5-medium → opus-5.5 · M`。
- 状态：
  - Hover：`surface-hover`，标题 → `--text-1`，右侧出现更多操作 `⋯`（替代时间）。
  - 选中：`surface-active` + 左侧 2px `--accent` 指示条（圆角、高度 20px、垂直居中，带 180ms 位移过渡）+ 标题 `--text-1`，**不加粗**。
- 分组标题："执行者 OPERATORS" → 中文模式显示"执行者"，英文显示 "Operators"；计数用胶囊样式；`+` 按钮 hover 显现。
- 289 条数据的分页器（`.op-pager`）改为列表底部"加载更多"的 ghost 行，或虚拟滚动。

### 5.6 Operator Hover Card

- L3 层：`surface-3` 85% + `backdrop-filter: blur(16px)` + `--elev-3` + `--r-lg`，宽 300px，`padding: 14px 16px`。
- 头部：标题 `--fs-ui` 600 + 状态胶囊（"待命"：`--text-3` 文字 + `surface-active` 底，`--r-full`，20px 高）。
- 第二行：ID `op-289-uou`（mono `--fs-meta`）+ 右侧复制图标按钮（替代"复制 ID"文字）。
- 分隔线 `--line-subtle`，然后 `grid-template-columns: 56px 1fr; row-gap: 8px` 的键值对：键 `--fs-meta --text-3`，值 `--fs-meta --text-1`；仅"分支"值用 mono。
- 进场 `--dur-slow` 浮现，带 6px 指向侧栏行的小三角（或左侧 8px 偏移对齐行中线）。

### 5.7 顶栏（主区）

- 高 48px，`padding: 0 16px`，背景 `surface-1` 80% + blur（滚动时出现 `--line-subtle` 底边线，静止时无线，制造"内容在下方滑过"的层次）。
- 左：会话标题 `--fs-title` 600 `--text-1`（ellipsis）。
- 其后 chips 统一规格：**高 26px、`--r-sm`、`padding: 0 8px`、`--fs-meta`**、背景透明、`1px --line-default` 边框，hover `surface-hover`：
  - 模型选择 chip：sans，左侧 12px 模型厂商图标，右侧 chevron 12px。
  - ID chip：mono，右侧复制图标。
  - 节点：不做 chip，纯文本 `--text-3` + 6px 在线点。
- 右侧："压缩对话"改为 ghost 文本按钮（禁用时 `--text-4`，无边框框体）；面板开关图标按钮 28px。

### 5.8 空状态（Empty State）

**核心改动：空状态时 Composer 上移，与 Hero 组成一个垂直居中的整体，消除大片空白。**

```
              [Logo 44px + 柔光]
         有什么可以帮你推进？           ← --fs-display 600 --text-1
   super-agent · sa/op-289-uou-ui · 2 个节点在线   ← --fs-meta --text-3

  ┌────────── Composer（宽 640px）──────────┐
  │                                          │
  └──────────────────────────────────────────┘

  ┌─────────────────┐ ┌─────────────────┐
  │ ⌘ 梳理项目结构   │ │ ◎ 审查未提交改动 │    ← 2×2 建议卡片
  │ 识别核心模块…    │ │ 查看工作区 diff… │
  └─────────────────┘ └─────────────────┘
  ┌─────────────────┐ ┌─────────────────┐
  │ ⚡ 拆解为任务     │ │ ↻ 继续上次任务   │
  └─────────────────┘ └─────────────────┘
```

- Logo：44px，背后 `radial-gradient(circle, rgba(138,180,248,.18), transparent 70%)` 120px 柔光；进场 300ms 淡入 + 轻微上浮。
- 建议卡片：2 列网格（符合规范 §3 "≥4 选项用 2 列"），补充第 4 项；每卡 `surface-2` + `--line-default` + `--r-lg` + `padding: 12px 14px`；首行 16px 图标 + 标题 `--fs-ui` 500；次行描述 `--fs-meta --text-3`；hover `--line-strong` + `translateY(-1px)` + `--elev-2`。
- 发送首条消息后，Composer 以 260ms 动画下沉到底部固定位置。

### 5.9 Composer 输入区

- 容器：`surface-2` + `1px --line-default` + `--r-lg`(12px→若需更圆润可用 16px) + `--elev-2`，最大宽 760px。
- **聚焦态**：边框 `--line-focus`（中性白 22%）+ 外环 `0 0 0 3px rgba(255,255,255,0.04)`，**移除蓝色描边与蓝色光晕**。
- 顶部上下文条（项目 / 分支 / 节点）：高 32px，`--fs-meta`；项目名 `--text-2`，分支名 mono `--text-3`，锁图标改为 `--text-3` 单色（非橙色），用 `·` 分隔；底部 `--line-subtle` 分隔线。
- 文本区：`--fs-body`，`padding: 12px 14px`，placeholder `--text-3`："补充指令…" + 灰色 `Ctrl+V 粘贴图片` 放到工具栏 tooltip 中。
- 底部工具栏（高 40px）：
  - 左：附件图标按钮（28px ghost）· 权限 chip（"全自动"，带盾牌图标，sans）· Effort chip（"Auto"）。
  - 右："Enter 发送" 提示仅在聚焦且输入为空时以 `--text-4 --fs-micro` 显示；发送按钮 30px 圆形：空态 `surface-active` + `--text-4` 图标，有内容 `--text-1` 底 + `surface-0` 图标，hover `scale(1.04)`。

### 5.10 右栏（功能面板）

- 标题栏 48px，与左右基线对齐，避让窗口按钮（见 5.1）。
- 区块标题统一：`--fs-micro` 500 `--text-3`，sans，计数用胶囊，区块间距 24px。
- **浏览器胶囊**（Chrome）：28px 高，`--r-full`，`surface-2`，左侧 favicon 14px + 状态点。
- **节点卡**（重点提升质感）：
  - `surface-2` + `--line-subtle` + `--r-lg` + `padding: 12px`。
  - 首行：在线点 + 节点名 `--fs-ui` 500（sans）+ 右侧"空闲"胶囊（`--fs-micro`，`surface-active`）。
  - 指标改为 **迷你进度条**：CPU / 内存 / 磁盘 / GPU 各一行或 2×2 网格；标签 `--fs-micro --text-3`，数值 `--fs-meta --text-2 tabular-nums`，下方 3px 高、`--r-full` 进度条（轨道 `rgba(255,255,255,.06)`，填充随负载在 `--ok → --warn → --danger` 间插值）。比 `CPU 18% · 内存 22.5/31.6G` 的等宽字符串直观且有质感。
- 工作目标分支：下拉选择器高 32px、`surface-2`、`--r-md`，分支名 mono。
- 主分支保护开关：轨道 32×18，开启色 `--accent`（降饱和后不再刺眼），关闭 `rgba(255,255,255,.12)`；滑块白色 + `0 1px 2px rgba(0,0,0,.4)`。
- 变更文件：空态改为带 20px 图标的居中小插图 + "工作区干净" `--fs-meta --text-3`；有文件时每行：状态字母徽章（M/A/D，`--fs-micro`，语义色 12% 底）+ 文件名 sans `--text-1` + 目录 mono `--text-3` ellipsis + 右侧 `+12 −3` tabular-nums。

### 5.11 聊天时间线

- 正文 `--fs-body` 400，行高 1.7，颜色 `--text-1`；`strong` 600，不用纯白。
- 用户气泡：`surface-2` + `--line-subtle` + `--r-lg`（右下角 4px）+ `--highlight-top`。
- 行内代码：去掉紫色 `#e9d5ff`，改为 `--text-1` + `rgba(255,255,255,.06)` 底 + `--r-sm`，mono `0.9em`。
- 代码块：`surface-0` 底 + `--line-default` + `--r-md`；头部语言标签 `--fs-micro --text-3`（sans），复制按钮 ghost。
- 工具调用组：折叠态单行 `--fs-meta --text-3` + 6px 状态点 + 工具图标；展开区左侧 1px `--line-subtle` 竖线缩进，体现层级。
- Markdown 列表符号：由 accent 色改为 `--text-3`，避免满屏蓝点。
- 消息间距：同一角色连续消息 8px，角色切换 24px。

### 5.12 弹窗与设置中心

- Modal：`surface-3` 不透明 + `--elev-3` + `--r-xl`；遮罩 `rgba(0,0,0,.6)` + blur(8px)。
- 头部 `--fs-title`，关闭按钮 28px ghost；底部按钮区右对齐，主按钮 `--text-1` 底 + `surface-0` 字，次按钮 ghost + `--line-default`。
- 设置导航：选中项 `surface-active` + 左侧 2px 指示条（与侧栏一致）；分组标题 `--fs-micro --text-3`。
- 引擎卡片网格：保持 2 列；卡片 `surface-2` + `--r-lg`；hover `--elev-2`。

### 5.13 按钮、输入、Chip 统一规格

| 组件 | 高 | 圆角 | 字号 | 默认 | Hover | Active | Focus | Disabled |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 主按钮 | 32 | md | ui 500 | `--text-1` 底 | 亮度 +6% | scale .98 | 2px 中性环 | 40% 透明 |
| 次按钮 | 32 | md | ui 500 | 透明 + line-default | surface-hover | surface-pressed | 同上 | `--text-4` |
| 图标按钮 | 28 | md | — | 透明 `--text-3` | surface-hover `--text-1` | surface-pressed | 同上 | `--text-4` |
| Chip | 26 | sm | meta | 透明 + line-default | surface-hover | surface-pressed | 同上 | `--text-4` |
| 输入框 | 32 | md | ui | surface-2 + line-default | line-strong | — | line-focus + 3px 4% 白环 | 50% |

- Focus 环统一为 `0 0 0 2px var(--surface-1), 0 0 0 4px rgba(255,255,255,.18)`（双层环，任何底色上都清晰），替代现有蓝色 `--focus-ring`。

### 5.14 图标

- 项目当前无图标库、以内联 SVG 为主：统一规范为 **16px 画布、1.5px 描边、圆角端点、`currentColor`**；小尺寸 12/14px 用于 meta 行。
- 建议新增 `components/icons.tsx` 集中管理（可参照 Lucide 风格手绘，避免引入依赖），替换文本符号（`→`、`+`、`⚙`、`AG/CX/CC`）。

### 5.15 滚动条、选区、Tooltip

- 滚动条：6px，默认透明，容器 hover 时显示 `rgba(255,255,255,.10)`，`--r-full`。
- 选区：`rgba(138,180,248,.28)`。
- Tooltip：L3 样式，`--fs-micro`，延迟 400ms 出现，120ms 淡入；替代原生 `title`（长路径仍保留 `title` 兜底）。

---

## 6. CSS 架构整理方案

1. **新建 `apps/web/src/styles/tokens.css`**：唯一的变量源（§3 全部 token），`main.tsx` 最先引入。
2. **`refresh.css` 并回原位**：其中每条规则按选择器合入 `styles.css` 对应位置，然后删除 `refresh.css`，消除"写三遍"的覆盖链。
3. **`styles.css` 按区域拆分**（不改选择器名、不改 TSX 结构，降低风险）：
   `base.css`（reset/字体/滚动条）· `layout.css`（app-shell/面板）· `sidebar.css` · `topbar.css` · `chat.css` · `composer.css` · `inspector.css` · `modal.css` · `settings.css`。
4. **硬编码清零**：81 个 hex 色值、21 种字号、16 种圆角、61 处阴影全部替换为 token；新增 lint 脚本（`scripts/check-css-tokens.mjs`，纯 Node 22）在 CI 中扫描 `apps/web/src/**/*.css`，禁止出现非 token 的 `font-size: Npx`、`border-radius: Npx`、`#hex`（白名单：tokens.css）。
5. 移除 `html[data-theme="light"]` 死代码（规范已定为纯深色）或明确保留为未来项——二选一，避免误导。

---

## 7. 分阶段实施路线

| 阶段 | 内容 | 涉及文件 | 预估 | 可感知收益 |
| --- | --- | --- | --- | --- |
| **P0 字体与刻度**（最高 ROI） | 内置 Inter / JetBrains Mono；mono 白名单落地；字号收敛到 6 档；字重收敛到 3 档 | tokens.css、styles.css、public/fonts | 0.5–1 天 | ★★★★★ "终端感"消失，排版立刻干净 |
| **P1 层级与材质** | Surface 3 层 + 阴影 3 档 + 内高光 + 噪点；主面板/右栏浮起；三栏 48px 基线；titleBarOverlay 对齐 | tokens.css、layout.css、desktop/main.ts | 1 天 | ★★★★☆ 空间感、"物体感" |
| **P2 侧栏重构** | 项目区色点化；Commander 卡片；Operator 2 行 + 引擎图标 + 选中指示条；分组标题 | sidebar.css、App.tsx（仅类名/结构微调）、icons.tsx | 1–1.5 天 | ★★★★☆ 信息密度翻倍、噪声减半 |
| **P3 主区体验** | 空状态 + Composer 居中联动；Composer 中性聚焦；顶栏 chips 统一；Hover card L3 | chat.css、composer.css、topbar.css、ChatTimeline.tsx、OperatorHoverCard.tsx | 1.5 天 | ★★★★☆ "完成度"显著提升 |
| **P4 右栏数据可视化** | 节点卡迷你进度条；变更文件行；开关/下拉统一 | inspector.css、App.tsx/NodesView.tsx | 1 天 | ★★★☆☆ 质感与专业度 |
| **P5 动效与细节** | 四态补齐；浮层进退场；选中条 FLIP；Tooltip 组件；滚动条 | 全局 | 1 天 | ★★★☆☆ "顺滑感" |
| **P6 架构收口** | refresh.css 合并、styles.css 拆分、token lint 入 CI；更新 ui-guidelines.md | styles/*、scripts、docs | 1 天 | 长期可维护，防止回退 |

> 每阶段独立成 PR（遵循"一个 PR 一个逻辑变更"），合入 `dev`。P0 + P1 完成后即可获得约 70% 的观感提升。

---

## 8. 需同步修订的 `docs/ui-guidelines.md` 条目

| 条款 | 现规范 | 建议修订 |
| --- | --- | --- |
| §1 | "强调色仅用于状态点与告警" | 补充：强调色还可用于"当前选中指示条"与开关；聚焦一律中性色 |
| §1 | "避免大色块与重阴影" | 补充 3 档 elevation 定义，明确"浮层允许 elev-3" |
| §5 | 次要元信息合并一行 | 保持，并补充"元信息使用 sans，仅 ID/分支/路径用 mono" |
| §6 | 项目未选中 6% 彩色底，选中 13% 底 + 32% 彩色描边 | 改为"6px 项目色圆点；选中为中性 `surface-active` 底 + 500 字重" |
| 新增 §9 | — | Design Token 刻度（字号 6 档、字重 3 档、圆角 4 档、间距 4px 网格、阴影 3 档、动效 3 档）及 mono 白名单 |
| §8 | 截图验收 | 补充对比基线：每阶段提交前后同视口（1600×1000、2000×1100）截图对比 |

---

## 9. 验收标准（可量化）

1. `--font-mono` 使用 ≤ 15 处，且全部在 §4 白名单内；中文字符不再以等宽字体渲染。
2. CSS 中字号种类 ≤ 6，字重种类 ≤ 3，圆角种类 ≤ 5（含 full），独立 hex 色值 ≤ 25（全部位于 tokens.css）。
3. 侧栏在 1100px 高视口下可见 Operator 数 ≥ 12 条。
4. 三栏顶部基线误差 0px；窗口控制按钮不与任何内容重叠。
5. 每个可交互元素具备 hover / active / focus-visible / disabled 四态（抽查 20 个元素）。
6. 文字对比度：`--text-3` 在 `surface-1` 上 ≥ 4.3:1（WCAG AA 大字/UI 文本）。
7. 空状态下 Hero + Composer + 建议卡片整体垂直居中，主区内无 > 30% 屏高的空白。
8. `pnpm build && pnpm typecheck && pnpm test` 通过；无头浏览器截图（遵循规范 §8）提交 Commander 复核。
9. 主观评审：邀请 3 人对改版前后截图盲评"高级感 / 质感"（1–5 分），改版均分提升 ≥ 1.5。

---

## 10. 风险与注意事项

- **字体体积**：Inter + JetBrains Mono 子集合计约 200KB，对 Electron 包体可忽略；Web 端 `font-display: swap` 避免阻塞首屏。字体许可均为 OFL，可内置分发。
- **`backdrop-filter` 性能**：仅用于 L3 浮层与顶栏；低端机/远程桌面可通过 `@supports` 与 `prefers-reduced-transparency` 降级为不透明背景。
- **噪点纹理**：使用 `position: fixed` 单层而非每个元素背景，避免重绘开销；在 Retina 屏需 `image-rendering` 测试，确保不出现摩尔纹。
- **规范冲突**：§6 项目配色修订需 Commander/产品确认后再改代码。
- **回归面**：侧栏 Operator 行结构调整会影响 `OperatorHoverCard` 定位与已有 Web 测试（`apps/web/test/*.test.ts`），P2 需同步验证。
- **范围控制**：本方案不改变任何交互流程与数据结构，仅视觉层与少量 DOM 结构；如需新增"⌘K 全局助手""继续上次任务"等功能入口，应另立任务。

---

## 附录 A · 改造前后关键对照

| 位置 | 现在 | 改造后 |
| --- | --- | --- |
| 分组标题 | `OPERATORS 289`（mono、大写、宽字距） | `执行者 (289)`（sans 11/500，计数胶囊） |
| Operator 行 | 3 行，~90px，`CX` 方框徽章，模型名 mono | 2 行，48px，引擎图标，`Codex · local-asus · glm-5.3` sans |
| 项目选中 | 彩色底 + 彩色描边 + 加粗白字 | 中性浅底 + 色点 + 500 字重 |
| 主标题 | 中文 700 粗体 | 600，`--text-1` |
| Composer 聚焦 | 蓝色描边 + 蓝光晕 | 中性白 22% 描边 + 4% 外环 |
| 节点指标 | `CPU 18% · 内存 22.5/31.6G`（mono 字符串） | 标签 + tabular 数值 + 3px 迷你进度条 |
| 空状态 | Hero 居中、Composer 沉底、中间大片空白 | Hero + Composer + 2×2 建议卡片整体居中 |
| 浮层 | 与背景同色、弱边框 | surface-3 + blur + elev-3 + 内高光 |
| 背景 | 纯平近黑 | 2.5% 噪点 + 面板顶部微光 |

## 附录 B · 审计数据来源

- `apps/web/src/styles.css`：4022 行；`font-mono` 53 处；`font-weight: 700` 14 处；`650` 7 处。
- 全部 CSS：字号 21 种、圆角 16 种、hex 色值 81 种、`box-shadow` 61 处。
- `apps/web/src/refresh.css`：覆盖层，重复定义 `--bg-* / --border-* / --text-*`。
- `apps/desktop/src/main.ts:85`：`titleBarOverlay height: 36`。
- `apps/web/package.json`：无图标库、无字体资源依赖。
