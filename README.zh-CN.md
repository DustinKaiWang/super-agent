<p align="center">
  <img src="docs/logo/super_agent_pelican_badge.svg" width="72" alt="Super Agent logo" />
</p>

<h1 align="center">Super Agent</h1>

<p align="center">
  <em>分布式 Commander × Operators AI 编码控制中枢 —— 主控用贵模型控质量，子 Agent 用便宜模型扛执行，大幅节省 Token 成本。</em>
</p>

<p align="center">
  <a href="README.md">English</a> | <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  ⚡ <a href="https://github.com/DustinKaiWang/super-agent/releases/latest"><b>一键下载</b></a> —— 按需选择附件：<br>
  <b><code>SuperAgent-v0.1.1.exe</code>（绝大多数用户下载这个）</b> —— Windows 独立桌面主程序（内置主控端 + 界面 + 本机执行节点），双击即用。<br>
  <b><code>SuperAgent-v0.1.1-mac-arm64.dmg</code>（Preview）</b> —— macOS Apple Silicon（M 系列）桌面主程序；未公证，首次打开若被 Gatekeeper 拦截，请先在终端执行一次 <code>xattr -cr "/Applications/Super Agent.app"</code>。<br>
  <b><code>super-agent-node-v0.1.1.exe</code>（仅多机协同需要）</b> —— 无界面托盘算力节点，装在其他局域网 Windows 机器上接入主控端；单机用户<b>无需</b>下载。<br>
  首次运行如遇 Windows SmartScreen 提示，请先核对 Release 页的 <code>SHA256SUMS.txt</code>，再点击「更多信息 → 仍要运行」。
</p>

<p align="center">
  <img src="https://img.shields.io/badge/node-22%2B-339933?logo=node.js&logoColor=white" alt="Node 22+" />
  <img src="https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/pnpm-workspace-F69220?logo=pnpm&logoColor=white" alt="pnpm" />
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20macOS-lightgrey" alt="Platforms" />
</p>

<p align="center">
  <img src="docs/assets/demo.gif" width="100%" alt="Super Agent 演示 —— 主控 Commander 跨 Windows / Linux 节点并行派发 Operator、审查 Diff 并合入受保护分支" />
</p>

<p align="center">
  <em>主控 Commander 跨 Windows / Linux 节点并行派发 Operator、审查 Diff 并合入受保护分支。</em>
</p>

---

> [!TIP]
> **你的 Token 账单到底花在哪。** AI 编码中 **80%~90% 的 Token 消耗**其实发生在翻代码库、改文件、跑构建/测试、查日志这类高频执行环节。Super Agent 让**主控（Commander）只用贵的强模型**做规划与 Diff 验收，把大头执行全部交给**便宜的快模型子 Agent（Operator）**——同等工程质量下**大幅压低 Token 成本**。

## 为什么选择 Super Agent？

在一台笔记本上串行跑多个重模型 Agent，慢、贵且脆弱。Super Agent 把 AI 编码变成一支**由你完全掌控的分布式 Agent 团队**。

| | |
| --- | --- |
| **① Commander × Operators 架构** | 一位架构师级 **Commander** 负责拆解规划、派单、Diff 审查与分支合并；多个 **Operator** 在各自隔离的 Git worktree（`sa/op-*`）中跨设备并行开发，互不踩代码。 |
| **② 贵模型当大脑，便宜模型当双手** | AI 编码里 80%~90% 的 Token 其实烧在翻代码库、改文件、跑测试、查日志这类高频体力活上；传统单 Agent 全程用最贵模型包办，账单自然暴涨。Super Agent 让**主控（Commander）用贵的强模型**专注拆解、决策与 Diff 验收，把大量耗 Token 的调研 / 编码 / 构建 / 测试全派给**便宜的快模型子 Agent（Operator）**——同等架构与交付质量下，直接省下绝大部分 Token 费用。 |
| **③ 突破单机性能瓶颈** | 多任务并发的编译、测试与多仓库构建，结合实时 CPU / 内存 / 磁盘 / GPU 遥测与多维打分路由，自动分流到局域网内空闲的 **Windows / Linux / Docker** 算力节点——主力开发机保持流畅冷静。 |
| **④ 无缝复用局域网多设备与已有订阅通道** | 同一局域网内的多台开发机或团队闲置设备一键接入后，可直接复用各机器上已登录的本机编程 CLI 环境与订阅通道（**Claude Code**、**Codex**、**Antigravity**），并支持 DeepSeek 等 OpenAI 兼容 SDK 引擎与自定义中转——无需重复配置，即可汇聚团队/多机闲置算力与额度。 |

## 架构一览

```mermaid
flowchart LR
    You["你"] --> C["Commander（贵/强模型 · 决策/验收）"]
    C --> R["控制中枢路由器（遥测 + 多维打分）"]
    R --> L["本机 Operators（便宜/快模型 · 调研/编码/测试，消化绝大部分 Token）"]
    R --> W["局域网 Windows 节点 Operators（便宜/快模型）"]
    R --> D["局域网 Linux Docker 节点 Operators（便宜/快模型）"]
    L --> T["隔离 Git Worktree（sa/op-*）"]
    W --> T
    D --> T
    T --> M["Diff 审查并合并到受保护的目标分支"]
```

一个控制中枢，多份隔离 worktree——所有改动都以审阅过的 Diff 落到工作目标分支，绝不直改 `main` / `master`。

## 控制台预览

| 主控并行派单与双节点实时硬件遥测 | Operator 单测通过与代码 Diff 审阅 |
| --- | --- |
| [![主控并行派单与双节点实时硬件遥测](docs/assets/console-commander.png)](docs/assets/console-commander.png) | [![Operator 单测通过与代码 Diff 审阅](docs/assets/console-diff.png)](docs/assets/console-diff.png) |

<sub>点击任意截图可查看 1280×800 全分辨率原图。</sub>

## 核心特性速览

- **多引擎与三层解耦** —— 引擎目录独立维护；Commander 可选全目录任意模型，Operator 走显式白名单池。
- **打破单引擎锁死与限流，从「盯屏监工」到「拍板人」**
  统一编排 Claude Code / Codex / Antigravity（本机 CLI 订阅复用）与 DeepSeek（OpenAI 兼容 SDK），按节点 / 引擎 / 模型多维路由，遇限流或报错自动冷却 5 分钟绕开；四大引擎适配器均为**零依赖纯 Node 22（无需安装 Python）**，其中 **Antigravity 为纯 CLI 模式**、**DeepSeek 为纯 SDK 模式**。Commander 自动把关构建单测、Diff 复核与视觉验收，开发者只做最终拍板。
- **Windows 主力机 × Linux 服务器跨 OS 无缝协同**
  主控端跑在本机 Windows，远程 Linux Docker 节点自动增量同步代码、容器内编译测试，并把干净的 Git commit 拉回合并——告别手工 SSH。
- **零重型基础设施，完全自托管**
  纯 SQLite，零外部数据库 / MQ 依赖；Windows 节点为内置便携 Node 的单文件 `super-agent-node-v<version>.exe`（双击进托盘）；独立桌面端为单文件 `SuperAgent-v<version>.exe`，自带 SHA-256 智能缓存秒开；Linux 节点只需本地执行 `pnpm bundle:node-linux` 生成自包含的 `deploy/super-agent-linux-node/` 目录，拷贝到任意 Linux 服务器在该目录下执行 `docker compose up -d`（兼容 `docker-compose`）；局域网免 Token 秒接。
- **实时硬件遥测 + 多维均衡路由** —— CPU / 内存 / 磁盘 / GPU 信号让负载始终落在真正扛得住的机器上。
- **Git Worktree 隔离 + 分支保护** —— 每任务独立 worktree 挂靠工作目标分支；`main` / `master` 主分支受保护。
- **深黑极简 Web 控制台** —— 中英文切换、深/浅主题、实时流式输出与 Diff 审阅。

## 快速开始

前置依赖：**Node 22+**、**pnpm**、**Git**。

> [!NOTE]
> **推荐优先使用 `SDK` 模式** —— 每个 Operator 独立隔离配置目录（不串号、无并发配置锁冲突），跨 Windows / Linux Docker 节点无需预装登录 CLI；配上便宜高速 API/中转即可开箱即用。需要复用本机或局域网机器**已登录的包月订阅**（如 Antigravity / Claude / Codex）时，再按需切到 `CLI` 模式——例如让主控 Commander 复用高阶订阅。

```bash
# 1. 安装并启动主控端
pnpm install
pnpm build
pnpm start            # 控制台访问 http://localhost:4310
```

> 开发热更新请改用 `pnpm dev`（server 与 web 以 watch 模式并行启动，控制台会打印访问地址）。

### macOS / Linux（源码运行）

四大引擎适配器均已**100% 去 Python 化（纯 Node 22）**，macOS / Linux 用户可直接从源码运行 Super Agent —— 无需预编译包，约 1 分钟即可跑起来。

> [!NOTE]
> Apple Silicon（M1/M2/M3/M4）用户可直接从 [Releases](https://github.com/DustinKaiWang/super-agent/releases/latest) 下载 `SuperAgent-v0.1.1-mac-arm64.dmg`；Intel Mac / Linux 用户及二次开发者请按本节源码构建运行。

**macOS 首次打开提示** —— 应用未做公证（未购买 Apple 开发者公证，安装包本身完好），macOS Gatekeeper 可能弹出「"Super Agent"已损坏，无法打开，你应该将它移到废纸篓」或「无法验证开发者」。两步解决：① 打开 `.dmg`，将 `Super Agent.app` 拖入**应用程序（Applications）**；② 在终端执行一次 `xattr -cr "/Applications/Super Agent.app"`（若只提示「无法验证开发者」，也可在**系统设置 → 隐私与安全性 → 仍要打开**放行）。之后即可正常双击启动。

macOS 前置依赖（Homebrew）：

```bash
brew install node@22 git && corepack enable && corepack prepare pnpm@9 --activate
```

Linux：请自行安装 **Node 22+** 与 **Git**，并用 Corepack 启用 pnpm（`corepack enable && corepack prepare pnpm@9 --activate`）。

克隆并启动：

```bash
git clone https://github.com/DustinKaiWang/super-agent.git
cd super-agent
pnpm install
pnpm dev
```

启动后访问 `http://localhost:5173`（开发态 Web 控制台，后端 API 监听 `4310`）。

若想以原生 Electron 桌面窗运行（而非浏览器），在 macOS / Linux 上执行：

```bash
pnpm dev:desktop   # 先构建工作区，再启动 Electron 桌面外壳
```

```bash
# 2. （可选）接入局域网算力节点

# Windows 节点 —— 打包单文件绿色版 exe，双击运行
pnpm bundle:node-win  # 生成 dist/super-agent-node-v<version>.exe

# Linux 节点 —— 本地构建部署目录，拷贝到任意 Linux 服务器
pnpm bundle:node-linux  # 就地生成 deploy/super-agent-linux-node/app/（不生成压缩包、不依赖 GHCR）
# 将整个 deploy/super-agent-linux-node/ 目录复制到任意 Linux 服务器，在该目录下执行：
docker compose up -d    # 兼容 docker-compose；更新代码后：docker compose up -d --build

# 独立桌面端 —— 一键打包内置便携 Node 的单文件 exe，双击即用
pnpm bundle:desktop-win  # 生成 dist/SuperAgent-v<version>.exe

# 独立桌面端 —— 打包 macOS Apple Silicon .dmg
pnpm bundle:desktop-mac  # 生成 dist/SuperAgent-v<version>-mac-arm64.dmg
```

3. 在 Web 控制台打开 **设置 → 执行节点 → + 添加远程节点**，填入 `http://<节点IP>:28731`（免 Token）。

## 项目结构

```
apps/
  server/        # 控制中枢：路由、遥测、会话、SQLite 持久化（端口 4310）
  web/           # 深黑极简 Web 控制台
  desktop/       # 独立 Electron 桌面控制台
  node-daemon/   # 局域网节点守护进程（端口 28731）
harnesses/       # 引擎适配器：claude-code、codex、antigravity、deepseek
packages/        # protocol 与 node-runtime
scripts/         # 打包脚本（bundle:node-win）与 Windows 托盘源码
deploy/          # super-agent-linux-node Docker 部署
```

## 文档

- [Linux Docker 节点部署](deploy/super-agent-linux-node/README.zh-CN.md)
- [飞书机器人配置接入 SuperAgent 完整教程](docs/feishu-setup.md)

## 开源协议

[MIT](./LICENSE) © Super Agent Contributors
