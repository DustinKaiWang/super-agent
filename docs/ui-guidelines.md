# Super Agent 前端 UI 视觉规范

适用范围：`apps/web/` 全部页面与组件。核心原则：**单一深色极简风、左对齐优先、密度可控、一屏可见、不截断不折行**。

## 1. 视觉风格

- 全站固定深色极简主题，**不提供黑白主题切换入口**，信息层级只靠留白、字重与低饱和色区分。
- 主色统一走 `--text-primary / --text-secondary / --text-muted`，强调色仅用于「状态点与告警」；按钮、Toggle 开关、侧栏选中态与徽章一律使用克制中性色值（见 §10），禁止暗色界面出现纯白大按钮与高饱和荧光蓝开关。
- 聚焦态一律使用中性色（`--line-focus` + 中性白外环），**禁止蓝色描边与蓝色光晕**。
- 区块之间用细边框（`--border-subtle`）与 8–14px 间距分隔，避免大色块与重阴影。
- 空间层级靠 **3 档 elevation** 表达，每升一层即「更亮一点 + 边框更清晰一点 + 阴影更深一点 + 顶部 1px 内高光」：
  - `elev-1`：L1 主面板、右栏（`surface-1` + `--line-subtle`）。
  - `elev-2`：L2 卡片、Composer、节点卡（`surface-2` + `--line-default`）。
  - `elev-3`：L3 **仅浮层允许**——hover card、下拉菜单、tooltip、Modal、Toast（`surface-3` + `--line-strong`）。
  阴影具体数值见 §9。

## 2. 左对齐优先

- 列表项、表单选项卡片、弹窗内容一律 `text-align: left`，严禁卡片内居中堆砌文字与徽章。
- 标题行、副文案行与右侧徽章（badge）使用 flex 两端对齐，徽章保持右侧紧凑胶囊形态。

## 3. 选项密度控制

- 单选/多选项 **≥ 4 个**时，禁止竖排单列大卡片；必须使用：
  - **2 列紧凑卡片网格**（`grid-template-columns: repeat(2, minmax(0, 1fr))`，容器限高内部滚动），或
  - 下拉选择器（`<select>`）。
- 紧凑卡片基准：`padding: 9px 11px`；第一行左名称（13px 半粗，单行 ellipsis）+ 右小徽章（11px 胶囊）；第二行 muted 11px 单行 ellipsis 说明。

## 4. 弹窗一屏可见

- 弹窗 `max-height: 84vh`，flex 纵向布局：**固定 header + 可滚动 body（`flex: 1 1 auto; min-height: 0; overflow-y: auto`）+ 固定 footer**。
- 常用表单项必须一屏完整露出、绝不裁切；关联短字段（如模型 + 节点）优先并排 2 列（`grid-template-columns: 1fr 1fr; gap: 12px`）。
- 分段控件（如权限级别）用横向紧凑按钮组，保证完整可见不换行不裁切。

## 5. 防截断与防折行

- 侧边栏为 **276px 单栏极简结构**，不再使用 52px 图标 Rail。
- 次要元信息（模型、节点、路径等）强制单行：
  `white-space: nowrap; overflow: hidden; text-overflow: ellipsis;`，合并到一行展示（如 `模型 · 节点`），禁止拆成多行碎词。
- 元信息一律使用 **sans**（数字配 `font-variant-numeric: tabular-nums`），**只有 ID、Git 分支名、文件路径**使用 mono（白名单见 §9.7）。
- 长路径/长 ID/项目全名必须配 `title` 全文提示；项目名自动去除尾部 `\` 与 `/`。

## 6. 常驻项目区配色

- 项目区位于侧边栏顶部、`max-height: 28vh; overflow-y: auto`，按项目 ID 稳定映射 **6 色低饱和暗调淡色**：
  淡雾蓝 `#60A5FA` / 淡青绿 `#34D399` / 淡薰衣草 `#A78BFA` / 淡琥珀 `#FBBF24` / 淡灰玫瑰 `#F472B6` / 淡松石 `#38BDF8`。
- 项目色仅以 **6px 项目色圆点**出现在项目行左侧，不再铺彩色底、不再加彩色描边或 2px 色条。
- 未选中：透明底 + `--text-2`（hover 用 `surface-hover` + `--text-1`）。
- 选中：中性 `surface-active` 底 + `--text-1` + **500 字重**；不加彩色底、不加彩色描边。

## 7. 设置页收口

- 设置页顶部 Tab 固定为 **`引擎与模型` | `执行节点` | `通知设置`**；节点管理、通知开关不再作为侧栏独立图标存在。
- 侧栏品牌栏只保留品牌标识与唯一 1 个 `⚙` 设置按钮；离线节点或待审批告警时在 `⚙` 右上角挂 6px 柔和状态圆点。
- 设置侧栏导航选中态只使用柔和选中背景块 `var(--surface-active)` + 高亮文字 `var(--text-1)`（500 字重），不再使用左侧亮蓝竖条 / 强调色描边。

## 8. L4 视觉验收约定

- 重大布局或弹窗改动后，须用无头浏览器（msedge / chrome / playwright）对新构建页面截图，供 Commander 看图复核后关闭任务。
- 截图重点核对：左对齐、2 列密度、弹窗一屏完整不裁切、侧栏单行 ellipsis、项目区低饱和淡色区分。
- **前后对比基线**：每个阶段提交前后，须在 **1600×1000** 与 **2000×1100** 同一视口（同浏览器、同缩放、同数据）各出一组截图，成对提交做前后对比。
- **窗口外壳核对（Windows / macOS）**：三栏顶部基线统一 **48px**（侧栏品牌栏 / 主区顶栏 / 右栏标题栏 / Windows `titleBarOverlay`）；右栏标题栏需以 `padding-right` 避让 Windows 窗口按钮 **138px** 安全区，标题与任何 badge 都不被遮挡、不与原生按钮重叠。

## 9. Design Token 刻度

Design Token 的**唯一来源**为 `apps/web/src/styles/tokens.css`（`main.tsx` 最先引入；P0 阶段新建，在此之前以 `styles.css` 顶部 `:root` 为准）。组件 CSS 不得再自建变量或写死刻度值，`refresh.css` 中重复定义的变量一律删除。

### 9.1 字号（6 档）

| Token | 字号 / 行高 | 用途 |
| --- | --- | --- |
| `--fs-display` | 20 / 28 | 空状态主标题、设置页标题 |
| `--fs-title` | 15 / 22 | 顶栏会话标题、弹窗标题 |
| `--fs-body` | 14 / 22 | 聊天正文、输入框 |
| `--fs-ui` | 13 / 20 | 列表项标题、按钮、表单 |
| `--fs-meta` | 12 / 18 | 元信息、chip、提示 |
| `--fs-micro` | 11 / 16 | 分组标签、徽章、计数 |

禁止出现 `x.5px` 半号字号；新增字号须先扩刻度（刻度数量不可增加）。

### 9.2 字重（3 档）

- 仅允许 **400 / 500 / 600**，删除 650 / 700。
- 中文标题 ≤ 600；选中态由颜色（`--text-2 → --text-1`）或 `surface-active` 底表达，不靠加粗，避免宽度跳动。

### 9.3 圆角（4 档 + full）

| Token | 值 | 用途 |
| --- | --- | --- |
| `--r-sm` | 6px | chip、徽章、小按钮、输入框内小控件 |
| `--r-md` | 8px | 列表行、按钮、下拉、输入框 |
| `--r-lg` | 12px | 卡片、hover card、Composer、建议卡片 |
| `--r-xl` | 16px | 主面板、Modal、设置面板 |
| `--r-full` | 999px | 状态胶囊、头像、圆形按钮 |

嵌套圆角 = 外层圆角 − 内边距。

### 9.4 间距（4px 网格）

`--sp-1: 4px` · `--sp-2: 8px` · `--sp-3: 12px` · `--sp-4: 16px` · `--sp-5: 20px` · `--sp-6: 24px` · `--sp-8: 32px` · `--sp-12: 48px`

侧栏左右内边距 12px、列表项内边距 8px 10px；面板内容内边距 16px；区块间距 24px；区块标题与内容 8px。

### 9.5 阴影 / Elevation（3 档）

| Token | 值 | 层 |
| --- | --- | --- |
| `--elev-1` | `inset 0 1px 0 rgba(255,255,255,0.03), 0 1px 2px rgba(0,0,0,0.30)` | L1 主面板、右栏 |
| `--elev-2` | `inset 0 1px 0 rgba(255,255,255,0.04), 0 4px 12px rgba(0,0,0,0.35), 0 1px 3px rgba(0,0,0,0.30)` | L2 卡片、Composer、节点卡 |
| `--elev-3` | `inset 0 1px 0 rgba(255,255,255,0.05), 0 16px 48px rgba(0,0,0,0.55), 0 4px 12px rgba(0,0,0,0.35), 0 0 0 1px rgba(255,255,255,0.08)` | L3 浮层（hover card、下拉、Modal、Toast） |

`elev-3` **仅浮层可用**，常规卡片不得使用。

### 9.6 动效（3 档）

| Token | 值 | 用途 |
| --- | --- | --- |
| `--dur-fast` | 120ms | hover 颜色、边框 |
| `--dur-base` | 180ms | 展开、选中指示条位移、按钮按压 |
| `--dur-slow` | 260ms | 浮层/弹窗进出场 |

退出比进入快约 30%，并保留 `prefers-reduced-motion` 降级。

### 9.7 mono 白名单

**仅以下内容允许使用 `--font-mono`**，其余一律 sans：

| 允许 | 示例 / 选择器 |
| --- | --- |
| 代码块、行内代码、Diff 行 | `.md-code-block`、`.diff-lines` |
| 命令预览、终端输出 | `.cmd-preview`、`.tool-content` |
| Git 分支名 | `sa/op-289-uou-ui`（分支 chip / 工作目标分支下拉） |
| 可复制的 ID | `op-289-uou`（ID chip、hover card 的 ID 行） |
| 文件路径 | `.rp-file-row` 中的路径部分 |

分组标题、卡片标题、模型名、节点名、指标数值、按钮文案、提示文字（如 `.section-label`、`.op-row-2`、`.composer-hint`、`.rp-section-head`、`.kpi-label`、`.kpi-val`、`.node-name`、`.meter-top`、`.model-table th`、`.approval-link`）**必须使用 sans**，数字配 `tabular-nums`。

## 10. 按钮 / Toggle 开关 / 侧栏导航 / 徽章克制原则

暗色界面以 Linear / Raycast / Claude Desktop 的「低饱和、低反差」质感为基准：

### 10.1 主操作按钮（禁止纯白实心块）

- 统一使用以下 Token，禁止在 `.btn-primary`、`.modal .btn-primary`、`.sm-main .btn-primary` 或组件 CSS 中写死 `background: var(--text-1)` / `#fff` 等纯白大按钮：

| Token | 暗色主题 | 亮色主题 |
| --- | --- | --- |
| `--btn-primary-bg` | `rgba(255, 255, 255, 0.11)` | `#1f2329` |
| `--btn-primary-border` | `rgba(255, 255, 255, 0.18)` | `#1f2329` |
| `--btn-primary-text` | `var(--text-1)` | `#ffffff` |
| `--btn-primary-hover` | `rgba(255, 255, 255, 0.17)` | `#2b3038` |
| `--btn-primary-hover-border` | `rgba(255, 255, 255, 0.28)` | `#2b3038` |

- 设置弹窗与通用弹窗的主按钮都必须走上述 Token；hover 仅柔和提亮，不加发光阴影。

### 10.2 Toggle 开关（禁止高饱和荧光蓝）

- 全站 `.switch / .slider` 及自定义 Toggle（如 `.rp-tool-toggle`、`.rp-protect-switch`、`.workspace-protection-switch`）统一使用以下 Token，禁止开启态写死 `var(--accent)` / `rgba(138, 180, 248, …)` 等荧光蓝：

| Token | 暗色主题 | 亮色主题 |
| --- | --- | --- |
| `--toggle-on-bg` | `#c9ced8` | `#272b33` |
| `--toggle-on-knob` | `#14161a` | `#ffffff` |
| `--toggle-off-bg` | `rgba(255, 255, 255, 0.12)` | `#d5d9e0` |
| `--toggle-off-knob` | `var(--text-3)` | `#ffffff` |

- 目标：开关状态一眼可辨，多卡同屏依然安静统一。

### 10.3 侧栏导航选中态

- 设置侧栏 `.sm-nav-item.active` 仅使用 `var(--surface-active)` 背景 + `var(--text-1)` 文字，移除左侧 2px 强调色竖条（`::before`）与 `inset` 蓝色阴影。

### 10.4 徽章与标签色值克制

- 模式徽章（`SDK` / `CLI`）、普通状态标签统一使用中性胶囊 Token，不使用荧光绿 / 荧光蓝大色块：

| Token | 暗色主题 | 亮色主题 |
| --- | --- | --- |
| `--badge-neutral-bg` | `rgba(255, 255, 255, 0.06)` | `#eef0f3` |
| `--badge-neutral-border` | `rgba(255, 255, 255, 0.10)` | `#dfe2e8` |
| `--badge-neutral-text` | `var(--text-2)` | `#3f4450` |

- 设置面板内 `.badge.running / .queued / .done / .merged` 收敛为中性胶囊；实时在线语义仅由 **6px 柔和绿点**（`var(--ok)`）表达。
- 引擎列表卡片不得重复展示自动填入的引擎模板介绍；仅显示用户自定义备注，模板说明收纳为卡片悬停 `title`。

### 10.5 顶栏与桌面窗口控件区（无缝过渡）

- 顶栏 `.app-chrome-bar` 背景与原生控件符色统一走 `--topbar-bg` / `--topbar-symbol`（暗色 `#14151A` / `#B0B4C0`，亮色 `#f6f6f7` / `#52525b`），右侧操作区背景透明，禁止再出现局部色块。
- `apps/desktop/src/desktop-api.ts` 的 `THEME_OVERLAY_COLORS` 必须与上述 Token 保持同值（暗/亮主题同步），否则 Windows `— □ ×` 区域会出现色差补丁。
- 顶栏内语言切换 `.lang-toggle` 与右侧操作组在当前顶栏高度内垂直居中。
