/** English dictionary for SettingsView.tsx — keys are the exact Chinese source strings passed to t(). */
export const enSettings: Record<string, string> = {
  // Engine descriptions (fallback + server-provided)
  'Anthropic 官方工程引擎，支持独立隔离 SDK 端点或 claude CLI':
    'Official Anthropic engineering engine, supporting isolated SDK endpoints or claude CLI',
  'Anthropic 官方工程引擎，支持独立隔离 SDK 端点（含自定义中转）或 claude CLI':
    'Official Anthropic engineering engine, supporting isolated SDK endpoints (incl. custom proxies) or claude CLI',
  'Google Antigravity 引擎，复用已登录 agy CLI（Pro/Ultra 账号）':
    'Google Antigravity engine, reusing the logged-in agy CLI (Pro/Ultra account)',
  'OpenAI Codex 引擎，支持 codex CLI 或独立隔离 SDK':
    'OpenAI Codex engine, supporting codex CLI or isolated SDK',
  'OpenAI Codex 引擎，支持 codex CLI（原生贴图/MCP/续聊）或独立 CODEX_HOME SDK':
    'OpenAI Codex engine, supporting codex CLI (images/MCP/resume) or isolated CODEX_HOME SDK',
  'Anthropic 官方工程引擎；SDK 模式独立隔离凭据（不与本机 ~/.claude 订阅冲突），需目标节点安装外部 @anthropic-ai/claude-code CLI（Linux 节点镜像已预装）；CLI 模式复用本机 claude CLI 订阅登录态':
    'Official Anthropic engineering engine; SDK mode uses isolated credentials (no conflict with local ~/.claude subscription) and requires the external @anthropic-ai/claude-code CLI on the target node (preinstalled in the Linux node image); CLI mode reuses the local claude CLI subscription login',
  'OpenAI Codex 引擎；SDK 模式独立隔离凭据（不与本机 ~/.codex 订阅冲突），需目标节点安装外部 @openai/codex CLI（Linux 节点镜像已预装）；CLI 模式复用本机 codex CLI 订阅登录态':
    'OpenAI Codex engine; SDK mode uses isolated credentials (no conflict with local ~/.codex subscription) and requires the external @openai/codex CLI on the target node (preinstalled in the Linux node image); CLI mode reuses the local codex CLI subscription login',
  'Pi Harness 引擎（仅 SDK 模式）：已内置纯 Node SDK，独立隔离凭据，无需安装外部 CLI；支持 Anthropic / OpenAI Chat / Responses 多协议凭据':
    'Pi Harness engine (SDK mode only): bundles a pure Node SDK with isolated credentials and needs no external CLI; supports Anthropic / OpenAI Chat / Responses multi-protocol credentials',
  'xAI Grok Build CLI 引擎；需目标节点安装 grok CLI（@xai-official/grok 或官方安装脚本），支持订阅登录态（grok login）或 OpenAI 兼容 API Key':
    'xAI Grok Build CLI engine; requires the grok CLI on the target node (@xai-official/grok or official install script), supporting subscription login (grok login) or an OpenAI-compatible API key',

  // Engine prerequisite hints (RoleEngineSelector)
  '独立隔离凭据（不与本机 ~/.claude 订阅冲突）；需目标节点安装外部 @anthropic-ai/claude-code CLI（Linux 节点镜像已预装）':
    'Isolated credentials (no conflict with local ~/.claude subscription); requires the external @anthropic-ai/claude-code CLI on the target node (preinstalled in the Linux node image)',
  '独立隔离凭据（不与本机 ~/.codex 订阅冲突）；需目标节点安装外部 @openai/codex CLI（Linux 节点镜像已预装）':
    'Isolated credentials (no conflict with local ~/.codex subscription); requires the external @openai/codex CLI on the target node (preinstalled in the Linux node image)',
  '已内置纯 Node SDK，独立隔离凭据，无需安装外部 CLI；支持 Anthropic / OpenAI Chat / Responses 多协议凭据':
    'Bundles a pure Node SDK with isolated credentials — no external CLI needed; supports Anthropic / OpenAI Chat / Responses multi-protocol credentials',
  '需目标节点安装 Grok Build CLI（macOS/Linux: curl -fsSL https://x.ai/cli/install.sh | bash；Windows: irm https://x.ai/cli/install.ps1 | iex；或 npm i -g @xai-official/grok），并执行 grok login 或配置 OpenAI 兼容 API Key':
    'Requires the Grok Build CLI on the target node (macOS/Linux: curl -fsSL https://x.ai/cli/install.sh | bash; Windows: irm https://x.ai/cli/install.ps1 | iex; or npm i -g @xai-official/grok), plus `grok login` or an OpenAI-compatible API key',
  '复用本机 CLI 订阅登录态（无需独立凭据；目标节点需已安装并登录对应 CLI）':
    'Reuses the local CLI subscription login (no separate credentials; the target node must have the matching CLI installed and logged in)',

  // SearchableModelInput
  '输入或选择实际模型 ID': 'Enter or pick model ID',
  '展开可选模型列表': 'Toggle model list',
  '搜索模型 ID 或名称...': 'Search model ID or name...',
  '正在获取可用模型列表...': 'Fetching available models...',
  '未拉取到模型，可直接手动输入 ID 回车': 'No models fetched — type an ID and press Enter',
  '无匹配模型': 'No matching models',

  // Node badge & creation
  ' · 已停用': ' · Disabled',
  ' · 离线': ' · Offline',
  '请选择绑定的运行节点（必选）': 'Please select a bound execution node (required)',
  '确定删除配置「{name}」及其模型列表吗？': 'Delete config "{name}" and its model list?',
  '测试通过 ({sec}s)': 'Test passed ({sec}s)',
  '模型测试失败': 'Model test failed',
  'CLI 可用': 'CLI available',
  'CLI 不可用': 'CLI unavailable',
  'Commander 配置已保存': 'Commander config saved',
  'Operator 配置已保存': 'Operator config saved',
  '暂仅支持本机节点': 'Local node only for now',
  '暂不支持远程节点': 'Remote nodes not supported yet',
  'Commander 与鹈鹕助理暂不支持远程节点，请选择本机节点':
    'Commander and Pelican assistant do not support remote nodes yet. Please select a local node.',

  // Section titles & nav
  '设置': 'Settings',
  '系统': 'System',
  '引擎配置': 'Engines',
  '{name} · 配置连接方式、运行节点与模型目录': '{name} · Configure connection, node & model catalog',
  '管理底层引擎接入与模型目录（按需新增，同一引擎可并存多个 SDK 或 CLI 通道）':
    'Manage engine connections and model catalogs (add multiple SDK or CLI profiles per engine)',
  'Commander 配置': 'Commander',
  '设置主调度器使用的引擎、默认模型、分支合并策略与全局附加指令':
    'Configure the orchestrator engine, default model, branch merge policy, and global custom instructions',
  'Operator 配置': 'Operators',
  '管理可派发给 Operator 的模型池、默认执行权限与追加提示词':
    'Manage dispatchable Operator model pool, default permissions, and custom prompt',
  '管理本机与远程执行节点的接入与运行状态': 'Manage local and remote execution nodes and their status',
  '通知设置': 'Notifications',
  '启用桌面通知后，任务完成或需要审批时会弹出系统提醒':
    'Show desktop notifications when tasks finish or require approval',
  '消息通道': 'Message Channels',
  '配置飞书机器人长连接，实现消息提醒与主人绑定':
    'Configure the Feishu bot long connection for message alerts and owner binding',
  '+ 新增配置': '+ New Config',
  '保存配置': 'Save',
  '关闭设置 (Esc)': 'Close settings (Esc)',

  // Engine overview cards
  '还没有引擎配置': 'No engine configurations yet',
  '选择一个引擎创建第一张配置卡片：': 'Pick an engine to create your first configuration:',
  '{bin} CLI': '{bin} CLI',
  '未填 Base URL': 'No Base URL set',
  '未绑定具体节点，可在所有在线节点上运行': 'Not bound to a specific node; can run on any online node',
  '不限节点': 'Any Node',
  '其他节点': 'Other Nodes',
  '已启用': 'Enabled',
  '已停用': 'Disabled',
  '暂无启用模型': 'No enabled models',
  '配置': 'Configure',
  '删除': 'Delete',

  // Engine editor
  '← 返回列表': '← Back to list',
  '删除配置': 'Delete Config',
  '连接与运行方式': 'Connection & Mode',
  'SDK 模式': 'SDK',
  '运行节点（绑定远程节点后，CLI 探测、测试模型与 Operator 派单将直接在该节点执行）':
    'Execution Node (CLI checks, model tests, and Operator runs execute on the bound node)',
  '未绑定节点（旧配置，建议补充绑定）': 'Unbound (legacy config — binding recommended)',
  '远程 ({endpoint})': 'Remote ({endpoint})',
  '主控本机': 'Control Plane Host',
  ' [离线]': ' [Offline]',
  '该配置尚未绑定具体节点（旧全局配置）。建议选择一个节点，确保 CLI 探测、测试模型与派单都有明确执行目标。':
    'This config is not bound to a node yet (legacy global config). Bind a node so CLI checks, model tests, and dispatch have a clear target.',
  'CLI 路径（留空自动探测 `{bin}`，复用本机登录态）':
    'CLI path (leave blank to auto-detect `{bin}` and reuse local login)',
  '留空自动探测 {bin}，或填写绝对路径': 'Leave blank to auto-detect {bin}, or enter full path',
  '保存路径': 'Save Path',
  '检测 CLI': 'Check CLI',
  '已保存 ({masked})，留空不变': 'Saved ({masked}), leave blank to keep',
  '首选凭据': 'Preferred Credential',
  '管理凭据与请求头 →': 'Manage credentials & headers →',
  '自动（按凭据中心优先级）': 'Auto (credential center priority)',
  '已失效或不兼容（自动回退）': 'Unavailable or incompatible (auto fallback)',
  '当前所选凭据已失效或不兼容，已自动回退到同协议优先级顺序':
    'The selected credential is missing or incompatible; falling back to same-protocol priority order',
  '保存连接': 'Save Connection',

  // Message Channels (ChannelsView)
  '已连接': 'Connected',
  '连接中': 'Connecting',
  '连接异常': 'Connection error',
  '未启用': 'Disabled',
  '未连接': 'Disconnected',
  '已保存密钥，留空则保持不变': 'Secret saved; leave blank to keep it',
  '输入 App Secret': 'Enter app secret',
  'App ID': 'App ID',
  'App Secret': 'App Secret',
  '飞书机器人（长连接）': 'Feishu bot (long connection)',
  '免公网 IP，手机飞书直连鹈鹕助理与各项目 Commander':
    'No public IP needed; mobile Feishu connects directly to the Pelican assistant and project Commanders',
  '刷新状态': 'Refresh status',
  '隐藏': 'Hide',
  '将 Operator 异常巡视预警主动推送到飞书': 'Push Operator anomaly patrol warnings to Feishu',
  '已关闭': 'Off',
  '保存中…': 'Saving...',
  '保存并应用': 'Save & apply',
  '安全白名单与配对绑定': 'Security allowlist & pairing',
  '解绑中…': 'Unbinding...',
  '解绑': 'Unbind',
  '暂未绑定主人 open_id': 'No owner open_id bound yet',
  '暂无配对码': 'No pairing code',
  '已复制配对码': 'Pairing code copied',
  '一键复制': 'Copy',
  '生成中…': 'Generating...',
  '生成新配对码': 'Generate new pairing code',
  '配对码用于在飞书发送 /bind 完成主人绑定，有效期至 {time}':
    'Send the pairing code with /bind in Feishu to bind the owner; valid until {time}',
  '配对码用于在飞书发送 /bind 完成主人绑定':
    'Send the pairing code with /bind in Feishu to bind the owner',
  '填入 App ID 与 App Secret 并开启上方开关，等待状态变为「已连接」':
    'Enter the App ID and App Secret, enable the switch above, and wait for Connected',
  '回到飞书开放平台「事件与回调」选择「使用长连接接收事件」，勾选 im.message.receive_v1 并发布新版本':
    'In Feishu Open Platform > Events & Callbacks, choose long connection, check im.message.receive_v1, then publish a new version',
  '在飞书里给机器人发送 /bind 配对码 完成主人绑定，即可直接发消息/截图给鹈鹕助理（支持 /status、/stop、/p 项目名）':
    'Send /bind with the pairing code to the bot in Feishu to bind the owner, then message or screenshot the Pelican assistant directly (/status, /stop, and /p project supported)',
  '已复制': 'Copied',
  '复制失败': 'Copy failed',
  '飞书通道配置已保存': 'Feishu channel settings saved',
  '已生成新配对码': 'New pairing code generated',
  '已解除绑定': 'Unbound',

  // Model catalog
  '模型目录 ({n})': 'Model Catalog ({n})',
  '获取中...': 'Fetching...',
  '从列表批量选择': 'Batch Pick Models',
  '+ 手动添加': '+ Add Manually',
  '显示名称': 'Display Name',
  '如 Sonnet 4.6 / DeepSeek Flash': 'e.g. Sonnet 4.6 / DeepSeek Flash',
  '实际请求模型 ID': 'Request Model ID',
  '输入或下拉选择': 'Type or select',
  '模型说明（给 Commander 选型：擅长什么、成本高低）': 'Model note (for Commander routing: strengths & cost)',
  '请选择或填写实际请求模型 ID': 'Please select or enter a request model ID',
  '添加': 'Add',
  '尚未添加模型。点击右上角「从列表批量选择」一键勾选模型，或点「+ 手动添加」。':
    'No models added yet. Use "Batch Pick Models" or "+ Add Manually" above.',
  '实际请求模型': 'Request Model',
  '附加 [1m] 上下文标记': 'Append [1m] context tag',
  '发送「你好 你是谁 请你以最短的方式回复」测试连通性': 'Send a short probe prompt to test connectivity',
  '测试中...': 'Testing...',
  '测试': 'Test',
  '删除模型': 'Delete model',
  '正常': 'OK',
  '异常': 'Error',

  // Commander config
  '使用的引擎配置': 'Active Engine Config',
  '不同引擎底层会话不互通，切换 Commander 引擎后对话记忆将重新开始，并在聊天区插入分隔线提示。':
    'Sessions are not portable across engines. Switching Commander engine resets conversation memory with a divider.',
  '请先在「引擎配置」中新增至少一张配置卡片。': 'Add at least one engine config in "Engines" first.',
  ' · 不可用（{reason}）': ' · Unavailable ({reason})',
  '该引擎当前无可用节点': 'No available nodes for this engine',
  '即将切换 Commander 引擎，保存后对话记忆将重置并重新开始。':
    'Commander engine will change — conversation memory will reset upon saving.',
  '默认模型': 'Default Model',
  '主调度器默认使用的模型': 'Default model used by the Commander',
  '请先在该引擎卡片中添加模型': 'Add models to this engine config first',
  '全局权限档位': 'Global Permission Level',
  'Operators 默认继承该权限档位': 'Operators inherit this permission level by default',
  '工作区自动（改文件放行，高危命令审批）': 'Workspace Auto (auto-edit files, approve risky commands)',
  '全自动（全程放行不弹窗）': 'Full Auto (auto-approve everything)',
  '只读（仅允许分析与检索）': 'Read-only (analysis & search only)',
  '自动合并分支': 'Auto-merge Branches',
  '验收 Operator Diff 通过后自动合入默认分支': 'Automatically merge into the default branch after reviewing Operator diff',
  'Commander 追加系统提示词': 'Commander Extra System Prompt',
  '追加到内置编排提示词之后': 'Appended after the built-in orchestration prompt',
  '例如：优先把检索和简单编码派给低成本模型；涉及数据库变更前必须向我确认...':
    'e.g. Route search & simple edits to fast models; always confirm before database schema changes...',
  '鹈鹕助理': 'Pelican Assistant',
  '配置鹈鹕助理专属的追加系统提示词与协作偏好':
    'Configure the Pelican assistant’s extra system prompt and collaboration preferences',
  '鹈鹕助理个性提示词': 'Pelican Assistant Personality Prompt',
  '追加到鹈鹕助理系统提示词之后，可设定称呼、语气与个人协作偏好':
    'Appended after the Pelican assistant system prompt for salutations, tone, and collaboration preferences',
  '例如：叫我老板，回复尽量简洁；日常优先整理成表格和行动清单...':
    'e.g. Call me boss and keep replies concise; summarize routine work as tables and action lists...',

  // Operator config
  'Operator 可派发模型池（{n}）': 'Dispatchable Operator Model Pool ({n})',
  '引擎配置管理目录 →': 'Manage Engine Catalog →',
  '+ 添加 Operator 模型': '+ Add Operator Model',
  '还没有配置引擎，请先前往「引擎配置」新增。': 'No engines configured yet. Add one in "Engines" first.',
  'Operator 池为空': 'Operator pool is empty',
  '仅展示在线节点、已启用引擎且有可用凭据的模型；请检查引擎状态或点击右上角「+ 添加 Operator 模型」。':
    'Only models on online nodes with enabled engines and available credentials are listed; check engine status or click "+ Add Operator Model" above.',
  '未绑定节点': 'Unbound Node',
  '引擎已停用': 'Engine Disabled',
  '引擎不可用': 'Engine Unavailable',
  '移出 Operator 池（保留在引擎目录）': 'Remove from Operator pool (keep in engine catalog)',
  '凭据：{name}': 'Credential: {name}',
  '凭据：{name} · {protocol}': 'Credential: {name} · {protocol}',
  '未绑定可用凭据': 'No available credential bound',
  '历史直连配置': 'Legacy direct config',
  '清除历史直连配置': 'Clear legacy direct config',
  '已清除历史直连配置': 'Legacy direct config cleared',
  'Operator 默认继承权限': 'Default Operator Permission',
  '与全局权限同步': 'Synced with global permission',
  '工作区自动（改文件放行，高危命令弹窗审批）': 'Workspace Auto (auto-edit files, prompt for risky commands)',
  'Operator 追加系统提示词': 'Operator Extra System Prompt',
  '追加到内置执行提示词之后': 'Appended after the built-in execution prompt',
  '例如：修改完 TypeScript 代码必须跑一次类型检查；结束时只输出不超过 5 行的简洁结论...':
    'e.g. Run typecheck after TypeScript edits; finish with a summary under 5 lines...',

  // Operator patrol (Tier-0 rules + Tier-1 cheap-model referee)
  '启用廉价模型巡检官（Tier-1 Referee）': 'Enable cheap-model referee (Tier-1 Referee)',
  '廉价模型巡检官 (Tier-1 Referee · 常驻开启)': 'Tier-1 Referee (Always On)',
  '仅在疑似死循环或连续报错时由廉价模型复核，兜底阈值由系统内置（单次约 500 Token）':
    'Reviews suspected doom loops or consecutive errors with a cheap model; system-managed thresholds, ~500 tokens per check',
  '巡检引擎': 'Referee Engine',
  '巡检模型': 'Referee Model',
  '请选择巡检引擎': 'Select referee engine',
  '请选择巡检模型': 'Select referee model',
  '请先在「凭据与模型」中启用至少一个模型':
    'Enable at least one model in Credentials & Models first',
  '保存巡视配置': 'Save Patrol Settings',
  '巡视配置已保存': 'Patrol settings saved',

  // Notifications
  '桌面通知': 'Desktop Notifications',
  '通知仅在页面处于后台或未聚焦时触发，避免打断当前操作。':
    'Only sent when the tab is in the background or unfocused.',
  '已开启': 'Enabled',
  '已拒绝': 'Denied',
  '当前环境不支持': 'Unsupported',
  '未开启': 'Disabled',
  '桌面通知已开启': 'Desktop notifications enabled',
  '未开启桌面通知': 'Desktop notifications not enabled',
  '启用桌面通知': 'Enable Notifications',

  // Modals in SettingsView
  '选择模型 · {name}': 'Select Models · {name}',
  '搜索模型 ID、名称或提供商...': 'Search model ID, name or provider...',
  '刷新中...': 'Refreshing...',
  '刷新列表': 'Refresh',
  '正在拉取可用模型列表...': 'Fetching available models...',
  '未获取到可用模型，请检查连接或 CLI 状态。': 'No models returned — check your connection or CLI status.',
  '✓ 已添加': '✓ Added',
  '+ 添加': '+ Add',
  '已选 {n} 个模型': '{n} models selected',
  '完成': 'Done',
  '添加 Operator 模型': 'Add Operator Model',
  '引擎目录中的模型均已加入池子。请先前往「引擎配置」添加新模型。':
    'All catalog models are already in the pool. Add more models in "Engines" first.',
  '+ 加入': '+ Add',
  '池内已有 {n} 个模型': '{n} models in pool',
  '新增引擎配置': 'New Engine Config',
  '选择引擎类型': 'Select Engine',
  '配置名称': 'Config Name',
  '备注名（可选）': 'Remark (optional)',
  '留空则仅显示引擎与模式，如：备用中转': 'Leave blank to show engine and mode only, e.g. Backup proxy',
  '例如：Claude · 办公室电脑 CLI': 'e.g. Claude · Office Mac CLI',
  '接入方式': 'Connection Mode',
  '运行节点（必选 · 每条引擎配置需绑定具体 Node）': 'Execution Node (required · bind to a specific node)',
  '请选择运行节点（必选）': 'Select an execution node (required)',
  '当前没有可用节点，请先在左侧「资源 · Nodes」中添加本机或远程节点后再创建引擎配置。':
    'No nodes available. Add a local or remote node under "Execution Nodes" first.',
  '创建中...': 'Creating...',
  '创建并配置': 'Create & Configure',

  // Skills Center (SkillsView) — minimal "directory is the source of truth" view
  '技能中心': 'Skills',
  '将含 SKILL.md 的技能文件夹放入平台专属目录即可自动生效，与本机引擎完全隔离':
    'Drop skill folders containing SKILL.md into the platform directory to activate them automatically, fully isolated from local engine skill directories',
  '打开技能目录': 'Open Skills Directory',
  '刷新': 'Refresh',
  '已刷新技能列表': 'Skill list refreshed',
  '技能目录': 'Skills Directory',
  '已打开技能目录': 'Skills directory opened',
  '打开失败，请手动打开': 'Failed to open; please open it manually',
  '复制路径': 'Copy path',
  '点击切换适用角色': 'Click to switch the applicable role',
  '{n} 个文件': '{n} files',
  '全部': 'All',
  '平台技能目录还是空的': 'The platform skills directory is empty',
  '点击「打开技能目录」，将包含 SKILL.md 的技能文件夹放入后点击刷新即可生效。':
    'Click "Open Skills Directory", drop in folders containing SKILL.md, then click Refresh to activate them.',
  // Commander model sync / unsaved guard
  '默认': 'Default',
  '新会话默认模型；保存时将同步切换当前空闲的 Commander 会话':
    'Default model for new sessions; saving also switches idle Commander sessions to it',
  '有未保存的更改': 'Unsaved changes',
  '有未保存的更改，确定关闭设置吗？': 'You have unsaved changes. Close settings anyway?',

  // Routing policy
  '调度策略': 'Routing Policy',
  '模型与 Harness 调度策略': 'Model & Harness Routing Policy',
  '全局共享，自动注入项目 Commander 与鹈鹕助理系统提示词（不注入 Operator）。你可在此直接编辑，也可让 Commander / 鹈鹕在评测后调用 `routing_policy` 工具自动沉淀。':
    'Shared globally and automatically injected into project Commander and Pelican assistant system prompts (not Operator). Edit it here directly, or let Commander / Pelican call the `routing_policy` tool after evaluation to update it.',
  '尚未配置': 'Not configured yet',
  '由 Commander 更新': 'Updated by Commander',
  '由鹈鹕更新': 'Updated by Pelican',
  '系统初始化': 'System initialized',
  '手动编辑': 'Edited manually',
  '更新于 {time}': 'Updated {time}',
  '变更原因：{reason}': 'Reason: {reason}',
  '例如：简单检索与改动优先派给轻量模型；跨文件重构使用强模型；...':
    'e.g. Route simple lookups and edits to lightweight models; use strong models for cross-file refactors;...',
  '内容超过 4000 字符上限，请精简后再保存':
    'Content exceeds the 4000-character limit. Please shorten it before saving.',
  '已保存': 'Saved',
  '输入章节标题': 'Section title',
  '未命名章节': 'Untitled section',
  '删除章节': 'Delete section',
  '点击编辑内容…': 'Click to edit...',
  '支持 Markdown：标题、列表、引用、代码块、加粗、斜体、链接':
    'Supports Markdown: headings, lists, blockquotes, code blocks, bold, italic, links',
  '可补充模块': 'Add module',
  '自定义章节': 'Custom section',
  '新增一个自定义 ## 章节': 'Add a custom ## section',
  'Markdown 原文': 'Markdown Source',
  '{n} 字 · 建议 ≤1000 字': '{n} chars · recommended ≤1000',
  '建议控制在 1000 字以内，上限 {max} 字符':
    'Recommended within 1000 characters; hard limit {max} characters',
  '调度原则与思路': 'Dispatch Principles',
  '给强模型的通用取舍框架：风险定档、一次过 vs 成本权重、并发跨节点/跨引擎摊平':
    'General trade-off framework for strong models: risk tiering, one-shot correctness vs cost, cross-node/cross-engine parallelism',
  '例如：按风险定档选模型——小改/检索用轻量模型，跨文件重构与发布前校验用强模型；能一次做对就不省那点 Token；独立子任务尽量跨节点、跨引擎并发摊平。':
    'e.g. Pick models by risk tier — lightweight for small edits/lookups, strong for cross-file refactors and pre-release checks; do not skimp on tokens when one-shot correctness matters; spread independent subtasks across nodes and engines.',
  'Harness 与模型实测调度': 'Harness & Model Benchmarks',
  '承接基准小测结果：记录实测性价比、工具稳定性与推荐分工，换模型跑测后更新此处':
    'Capture benchmark results: measured cost-effectiveness, tool-call stability and recommended division of labor; update after re-benchmarking new models',
  '例如：Claude Code 工具调用稳定但成本高，适合复杂重构；DeepSeek 性价比高，适合批量检索与小改；Codex 适合代码审查与单测补全。':
    'e.g. Claude Code has stable tool use but is costly, suited to complex refactors; DeepSeek is cost-effective for batch lookups and small edits; Codex suits code review and unit-test completion.',
  '节点分工与环境边界': 'Node Roles & Environment Boundaries',
  '监控指标看不出的物理/环境边界：如无 GUI 研发/CI vs Windows 打包与本机浏览器截图验收':
    'Physical/environment boundaries not visible in metrics: e.g. headless Linux dev/CI vs Windows packaging and local browser screenshot verification',
  '例如：Linux 节点无 GUI，只跑研发与 CI 验证；Windows 节点负责打包与安装包冒烟；浏览器截图验收需回到本机节点执行。':
    'e.g. Linux nodes are headless and only run development and CI checks; Windows nodes handle packaging and installer smoke tests; browser screenshot verification runs on the local node.',
  '踩坑避雷与补充经验': 'Pitfalls & Additional Lessons',
  '硬禁忌、引擎偶发报错绕过法、以及其他想长期提醒 Commander 的零散经验':
    'Hard don’ts, workarounds for sporadic engine errors, and other scattered lessons to remind the Commander long-term',
  '例如：不要在同一节点同时起多个 CLI 引擎；遇到某引擎偶发超时先重试一次再降级；禁止跳过类型检查与单测直接收尾。':
    'e.g. Do not launch multiple CLI engines on the same node at once; retry once before falling back on sporadic engine timeouts; never skip typecheck and tests before wrapping up.',
  '其他自定义段落': 'Other Custom Sections',
  '不在标准四栏中的前言或自定义 ## 段落，已原样保留，可继续编辑':
    'Preamble or custom ## sections outside the standard four sections, preserved as-is and still editable',

  // Credentials & Models (CredentialsView + SettingsView guide banner)
  '凭据与模型': 'Credentials & Models',
  '一次录入 Key 与支持的接口协议，所有在线节点的兼容 SDK 引擎自动复用；同协议按排序自动故障转移':
    'Enter a key and supported API protocols once; every online node reuses it for compatible SDK engines, with automatic same-protocol failover in priority order',
  '+ 新增凭据': '+ New Credential',
  '正在加载凭据…': 'Loading credentials...',
  '重试': 'Retry',
  '还没有凭据': 'No credentials yet',
  '点击右上角「+ 新增凭据」，录入一次 Key 即可供全部在线节点复用。':
    'Click "+ New Credential" above to enter a key once and reuse it on all online nodes.',
  '未启用协议端点': 'No enabled protocol endpoints',
  '{n} 个模型': '{n} models',
  '拖拽排序': 'Drag to reorder',
  '未命名凭据': 'Unnamed credential',
  '未设置 Key': 'No API Key',
  '测试中…': 'Testing...',
  '失败': 'Failed',
  '上移': 'Move up',
  '下移': 'Move down',
  '一键测活': 'Test All',
  '删除中…': 'Deleting...',
  '确认删除': 'Confirm Delete',
  '未返回测试结果': 'No test result returned',
  '已删除凭据': 'Credential deleted',
  '凭据已保存': 'Credential saved',
  '适配 Claude Code': 'for Claude Code',
  '适配 Codex': 'for Codex',
  '适配 Pi / 通用兼容': 'for Pi / generic compatibility',
  '适配飞书语音 ASR': 'for Feishu voice ASR',
  '请先填写 Base URL': 'Enter a Base URL first',
  'Base URL 需为 http(s):// 开头的完整地址':
    'Base URL must be a full http:// or https:// address',
  '请先启用并填写对应协议的 Base URL':
    'Enable and fill the Base URL for the selected protocol first',
  '请先勾选要导入的模型': 'Select models to import first',
  '已导入 {n} 个模型': 'Imported {n} models',
  '请输入模型 ID': 'Enter a model ID',
  '至少保留一个适用协议': 'Keep at least one protocol',
  '至少保留一个已开启的协议端点': 'Keep at least one protocol whose endpoint is enabled',
  '该协议端点已关闭，模型不会同步到对应引擎':
    'This endpoint is switched off, so the model will not be synced to that engine',
  '模型仅同步到已开启的协议端点': 'Models only sync to protocol endpoints that are switched on',
  '有 {n} 个已启用模型未勾选已开启的协议，不会同步到引擎':
    '{n} enabled models do not include any switched-on protocol and will not be synced to an engine',
  '一键适配已启用协议': 'Align to enabled protocols',
  '已为 {n} 个模型补齐已开启协议': 'Added the switched-on protocols to {n} models',
  '已为 {n} 个未关联任何已开启端点的模型自动勾选 {protocol}':
    'Auto-checked {protocol} for {n} models that matched no switched-on endpoint',
  '请填写凭据名称': 'Credential name is required',
  '已启用的协议必须填写 Base URL': 'Enabled protocols must have a Base URL',
  '{protocol} 的 Base URL 需为 http(s):// 地址':
    '{protocol} Base URL must be an http(s):// address',
  '编辑凭据': 'Edit Credential',
  '新增凭据': 'New Credential',
  'Key 仅保存在主控服务，所有节点按协议自动复用':
    'Keys stay on the control plane and are reused across all nodes by protocol',
  '凭据名称': 'Credential Name',
  '例如：OpenCode Go 主通道': 'e.g. OpenCode Go primary',
  'API Key': 'API Key',
  '输入 API Key': 'Enter API Key',
  '显示': 'Show',
  '服务地址（Base URL）': 'Base URL',
  '填一次域名即可，各协议自动补齐 /v1；如厂商分路径可按协议单独覆盖':
    'Enter the domain once; /v1 is appended automatically per protocol. Override per protocol for vendors with custom paths.',
  '填写上方服务地址后自动生成': 'Auto-generated after entering the Base URL above',
  '自定义': 'Override',
  '自定义端点 URL': 'Custom endpoint URL',
  '为该协议单独设置端点 URL': 'Set a custom endpoint URL for this protocol',
  '恢复为统一服务地址自动派生': 'Reset to the URL derived from the Base URL',
  '多协议端点': 'Multi-Protocol Endpoints',
  '请先启用该协议': 'Enable this protocol first',
  '× 连接超时': '× Connection timed out',
  '× 网络错误': '× Network error',
  '× 失败': '× Failed',
  '自定义请求头（可选）': 'Custom Headers (optional)',
  '已配置 {n} 项': '{n} configured',
  '展开': 'Expand',
  '收起': 'Collapse',
  '每行一条 Header: Value，支持 {{session_id}} 模板变量':
    'One Header: Value per line; supports the {{session_id}} template variable',
  '第 {lines} 行格式有误，请使用「Header: Value」格式':
    'Line {lines} is invalid — use the "Header: Value" format',
  '自定义请求头格式有误：第 {line} 行应为「Header: Value」':
    'Invalid custom headers: line {line} must use the "Header: Value" format',
  '请先修正自定义请求头格式': 'Fix the custom header format first',
  '为 Claude Code SDK 启用 1M 上下文窗口':
    'Enable the 1M context window for Claude Code SDK',
  '修正中转 Usage 计数（防误触发压缩循环）':
    'Fix relay Usage accounting (prevents compaction loops)',
  '仅用于会将缓存重复计入 input_tokens 的第三方 Anthropic 中转；官方直连无需开启。':
    'Only for third-party Anthropic relays that double-count cached tokens in input_tokens; not needed for the official endpoint.',
  'Usage 修正': 'Usage fix',
  '统一模型目录': 'Unified Model Catalog',
  '选择协议': 'Select protocol',
  '拉取中…': 'Fetching...',
  '拉取模型': 'Fetch Models',
  '手动输入模型 ID': 'Enter model ID manually',
  '请先在上方启用并填写至少一个协议端点，再拉取或添加模型':
    'Enable and fill at least one protocol endpoint above before fetching or adding models',
  '搜索模型…': 'Search models...',
  '反选': 'Invert',
  '一键导入 ({n})': 'Import ({n})',
  '已存在': 'In catalog',
  '尚未导入模型，可拉取后一键导入或手动添加':
    'No models imported yet — fetch and import, or add one manually',
  '创建凭据': 'Create Credential',
  'SDK 引擎的 API Key 与模型已统一在「凭据与模型」集中管理，并自动同步到全部在线节点':
    'SDK engine API keys and models are now managed centrally in "Credentials & Models" and synced to all online nodes',
  'SDK 引擎的 API Key 与模型已统一在「凭据与模型」集中管理，并自动同步到全部在线节点 → 前往管理':
    'SDK engine API keys and models are now managed centrally in "Credentials & Models" and synced to all online nodes → Manage',
  '前往管理 →': 'Manage →',
  '可用模型': 'Available Models',
  '由统一凭据中心按协议自动同步':
    'Automatically synced by protocol from the unified Credentials Center',
  '去凭据中心管理 →': 'Manage in Credentials Center →',
  '当前尚无匹配此引擎协议的凭据模型':
    'No credential models match this engine protocol yet',
  '去凭据中心导入 →': 'Import from Credentials Center →',
  '支持 1M 上下文': 'Supports 1M context',

  // Inline model pricing (Wave 3-B)
  '单价': 'Pricing',
  '模型单价': 'Model Pricing',
  '配置每百万 Token 单价': 'Set per-million-token pricing',
  '输入 / 1M': 'Input / 1M',
  '输出 / 1M': 'Output / 1M',
  '缓存读 / 1M': 'Cache read / 1M',
  '缓存写 / 1M': 'Cache write / 1M',
  '可选': 'Optional',
  '币种': 'Currency',
  '套用参考预设': 'Apply reference preset',
  '套用参考预设…': 'Apply reference preset...',
  '★ {label}（推荐）': '★ {label} (Recommended)',
  '套用推荐': 'Apply Recommended',
  '一键套用推荐预设': 'Apply recommended preset',
  '参考价，可按实际账单修改': 'Reference price; adjust to match your actual bill',
  '清除单价': 'Clear Pricing',
  '保存后将清除该模型单价': 'Saving will clear this model’s pricing',
  '单位：每 1M Tokens，可填小数': 'Per 1M tokens; decimals allowed',
  '{field} 请输入有效数字': '{field}: enter a valid number',
  '{field} 不能为负数': '{field}: cannot be negative',
  '模型「{model}」的单价输入无效：{error}':
    'Invalid pricing for model "{model}": {error}',
  '每 1M Tokens：输入 {input} · 输出 {output} · 缓存读 {cacheRead} · 缓存写 {cacheCreation}':
    'Per 1M tokens: input {input} · output {output} · cache read {cacheRead} · cache write {cacheCreation}',

  // Commander handover & failover (Wave 3-B2)
  '自动交接与故障转移': 'Auto Handover & Failover',
  '配置切换 Harness 自动交接简报与 Commander 两级故障转移链':
    'Configure automatic handover briefs on Harness switch and the Commander two-tier failover chain',
  '切换 Harness 自动交接': 'Auto Handover on Harness Switch',
  '切换 Harness 时异步生成交接简报，不阻塞输入':
    'Generate a handover brief asynchronously when switching Harness, without blocking input',
  'Commander 两级故障转移': 'Commander Two-Tier Failover',
  '优先 L1 同引擎多凭据切换，失败后自动进入 L2 备选引擎链':
    'Prefer L1 same-engine multi-credential failover; fall back to the L2 alternate engine chain on failure',
  'L2 备选引擎链（{n}）': 'L2 Fallback Engine Chain ({n})',
  '尚未配置备选引擎链，仅启用 L1 同引擎多凭据容错。':
    'No fallback engine chain configured; only L1 same-engine multi-credential failover is active.',
  '选择备选引擎': 'Select fallback engine',
  '默认模型（可选）': 'Default model (optional)',
  '暂无可用引擎，请先在「执行节点」中探测本机 CLI，或前往「凭据与模型」添加凭据。':
    'No engines available. Probe a local CLI in "Execution Nodes" first, or add a credential in "Credentials & Models".',
  '高级选项': 'Advanced options',
  '交接快模型摘要覆盖': 'Handover Summarizer Override',
  '交接简报默认自动挑选快模型，也可指定凭据与模型':
    'The handover brief picks a fast model automatically by default; you can also pin a credential and model',
  '交接摘要凭据': 'Summarizer Credential',
  '自动挑选快模型': 'Auto-pick a fast model',
  '交接摘要模型': 'Summarizer Model',
  '自动挑选该凭据模型': 'Auto-pick from this credential',
  '交接超时（秒）': 'Handover Timeout (seconds)',
  '切换或故障转移时等待交接简报的最长时间（2–30 秒）':
    'Max wait for the handover brief on switch or failover (2–30 s)',
  'Sticky 冷却（分钟）': 'Sticky Cooldown (minutes)',
  '故障转移后保持备选引擎的冷却时间，0 表示立即尝试回切（0–60 分钟）':
    'How long to stay on the fallback engine after failover; 0 means try switching back immediately (0–60 min)',
  '保存故障转移配置': 'Save Failover Settings',
  '故障转移配置已保存': 'Failover settings saved',
  '保存失败：{error}': 'Save failed: {error}',
  '加载失败：{error}': 'Load failed: {error}',
  '加载中…': 'Loading...',

  // Global custom instructions (SettingsView → Commander)
  '全局附加指令': 'Global Custom Instructions',
  '追加到 Commander 系统提示词末尾，适合个人通用偏好；项目规范建议写在仓库 AGENTS.md。':
    'Appended to the end of the Commander system prompt. Best for personal general preferences; put project conventions in the repository AGENTS.md.',
  '例如：默认简洁中文回复，给方案先亮推荐倾向。':
    'e.g. Reply concisely in Chinese by default; lead with a recommended option when presenting choices.',
  '清空': 'Clear',
  '保存成功': 'Saved successfully',
  '保存': 'Save',
  '保存失败': 'Save failed',
  '恢复默认': 'Use default',
  '字符数 / 估算 Token': 'Characters / estimated tokens',
  '{chars} 字符 · 约 {tokens} tokens': '{chars} chars · ~{tokens} tokens',

  // Quick-entry global shortcut card
  '全局快捷键': 'Global Shortcut',
  '在任意应用中唤醒鹈鹕助理快捷输入': 'Wake Pelican Assistant quick entry from any app',
  '启用全局快捷键': 'Enable global shortcut',
  '唤醒快捷键': 'Wake shortcut',
  '请按下快捷键组合…，按 Esc 取消': 'Press a shortcut combination... (Esc to cancel)',
  '立即试用': 'Try Now',
  '当前桌面客户端版本暂不支持全局快捷键设置':
    'This desktop client version does not support global shortcut settings yet',
  '快捷键注册失败，可能已被系统或其他应用占用。':
    'Shortcut registration failed; it may already be in use by the system or another app.',
  '仅桌面客户端支持全局快捷键唤醒鹈鹕助理':
    'Global shortcut to wake Pelican Assistant is only available in the desktop client',
  '快捷键注册失败：{reason}': 'Shortcut registration failed: {reason}',
  '该按键不可用，请按下修饰键（Ctrl / Alt / Shift / Command）加一个主键，按 Esc 取消':
    'That key is not usable. Hold a modifier (Ctrl / Alt / Shift / Command) plus a main key, or press Esc to cancel',
  '恢复为平台默认快捷键': 'Restore the platform default shortcut',
  'Windows 下系统保留了 Win 键，请改用 Ctrl / Alt + Shift 组合':
    'Windows reserves the Win key; use Ctrl / Alt + Shift instead',
  '常用预设': 'Common presets',
  '推荐': 'Recommended',
  '全局快捷键未启用，录制新快捷键或点选预设将自动开启':
    'Global shortcut is disabled. Recording or picking a preset will enable it automatically.',
  '检测到系统输入法拦截了该按键（如 Windows 下的 Ctrl + Space），可直接点击下方预设或切换英文输入法后再试':
    'The system IME intercepted that key (e.g. Ctrl + Space on Windows). Pick a preset below or switch to an English input method and try again.',
  '输入法正在处理该按键，请切换英文输入法后再录制，或直接点击下方预设':
    'The input method is handling that key. Switch to an English input method to record, or pick a preset below.',

  // Commander context compaction threshold (Wave 2C)
  'Commander 上下文压缩阈值': 'Commander Context Compaction Threshold',
  '作用于 Commander 与 Goal Runner（Goal 按 75%/92% 比例联动），Operator 维持低上下文策略':
    'Applies to Commander and Goal Runner (Goal scales at 75%/92%); Operators stay on low-context compaction',
  '紧凑 · 120K': 'Compact · 120K',
  '均衡 · 256K': 'Balanced · 256K',
  '扩展 · 512K': 'Extended · 512K',
  '深度 · 自适应': 'Deep · Adaptive',
  '更省 Token，适合短对话': 'Lower token usage, ideal for short chats',
  '推荐 · 兼顾记忆与成本': 'Recommended · Balances memory and cost',
  '长上下文记忆，适合大型复杂任务': 'Longer context window for complex multi-step work',
  '自动适配模型可用上限': 'Adapts automatically to model context limit',
  '跟随全局': 'Follow global',
  '跟随全局（当前为 {level}）': 'Follow global (currently {level})',
  '使用设置页的全局阈值': 'Use the global threshold from Settings',
  // Operator pool route view (OperatorPoolCard)
  '思考强度': 'Reasoning',
  '思考强度：{label}': 'Reasoning effort: {label}',
  '思考·{level}': 'Reasoning · {level}',
  '思考·多档': 'Reasoning · Mixed',
  '默认思考强度：{level}': 'Default reasoning effort: {level}',
  '各路由默认思考强度不一致': 'Default reasoning effort differs across routes',
  'Antigravity CLI 按模型名区分思考档位': 'Antigravity CLI selects reasoning tiers by model name',
  '自动': 'Auto',
  '低': 'Low',
  '中': 'Med',
  '高': 'High',
  '极高': 'Max',
  // Operator dispatch pool real-time weight (OperatorPoolCard)
  '权重': 'Weight',
  '当前权重 {weight}（推荐打分 {delta}，实时生效不破坏缓存）':
    'Current weight {weight} (score {delta}; applied live without breaking the cache)',
  '离线或不可用路由不可调整权重': 'Offline or unavailable routes cannot adjust weight',
  '调整 {model} 权重': 'Adjust weight for {model}',
  '{label}档（权重 {weight} · 打分 {delta}）': '{label} ({weight} · score {delta})',
  '已更新权重：{model} → {label}（{weight}）': 'Weight updated: {model} → {label} ({weight})',
  '全部节点': 'All nodes',
  '全部引擎': 'All engines',
  '展开全部': 'Expand all',
  '收起全部': 'Collapse all',
  '管理凭据与模型 →': 'Manage credentials & models →',
  '引擎与模式': 'Engine & mode',
  '归属凭证': 'Credential',
  '状态': 'Status',
  '{n} 条路由': '{n} routes',
  '移出该路由': 'Remove this route',
  '本机 CLI': 'Local CLI',
  '未绑定': 'Unbound',
  '移出该模型（全部路由）': 'Remove this model (all routes)',
  '筛选后没有匹配的路由': 'No route matches the current filters',
  '暂无已启用的 Operator 模型，点击右上角「+ 添加 Operator 模型」即可按 SDK 凭据或节点 CLI 直接添加。':
    'No Operator model is enabled yet. Use "+ Add Operator Model" in the top-right to add one via SDK credentials or a node CLI.',

  // Credentials & Models view, cards, node selector, and API/subscription modals
  '以凭据为唯一顶层单位，统一管理 API 凭据与本机/远端节点订阅；不再区分 SDK/CLI':
    'Manage API credentials and local/remote node subscriptions as top-level units; no separate SDK/CLI split',
  '+ 新增 API 凭据': '+ New API Credential',
  '+ 新增节点订阅': '+ New Node Subscription',
  '可新增 API 凭据或登记本机/远端节点订阅，统一管理可用模型与生效节点。':
    'Add an API credential or register a local/remote node subscription to manage available models and target nodes in one place.',
  '节点订阅': 'Node Subscription',
  '节点离线 · 重连后自动恢复': 'Node offline · restores automatically on reconnect',
  '节点离线': 'Node offline',
  '已勾选 Harness：{name}': 'Enabled harness: {name}',
  '全部在线节点': 'All online nodes',
  '移除离线节点绑定': 'Remove offline node binding',
  '移除此离线节点绑定': 'Remove this offline node binding',
  '已移除离线节点绑定': 'Offline node binding removed',
  '编辑 API 凭据': 'Edit API Credential',
  '新增 API 凭据': 'New API Credential',
  'Key 仅保存在主控服务；一次填写 Base URL，按原生协议兼容 Harness':
    'The key stays on the control plane; enter the Base URL once to serve harnesses compatible with each native protocol',
  '第 {lines} 行格式有误': 'Invalid format on line {lines}',
  '请先启用并填写有效的 Base URL': 'Enable and fill a valid Base URL first',
  '未获取到模型': 'No models fetched',
  '模型「{model}」单价无效：{error}': 'Invalid pricing for model "{model}": {error}',
  '服务地址 (Base URL)': 'Base URL',
  '填一次域名即可，各上游协议自动派生端点路径；若厂商分路径可展开下方高级区单独覆写':
    'Enter the domain once; endpoint paths are derived for each upstream protocol. For vendors with separate paths, expand Advanced below to override them.',
  '支持的上游协议': 'Supported Upstream Protocols',
  '高级：按协议路径覆写': 'Advanced: per-protocol path overrides',
  '已自定义路径': 'Custom path',
  '填写上方 Base URL 后自动派生': 'Auto-derived after entering the Base URL above',
  '覆写': 'Override',
  '启用 Harness（按原生协议兼容）': 'Enabled Harnesses (native protocol compatible)',
  '需要 {p}': 'Requires {p}',
  '支持：{p}': 'Supports: {p}',
  '需先开启 {p}': 'Enable {p} first',
  '仅节点订阅': 'Node subscription only',
  '无匹配节点': 'No matching nodes',
  '已认证': 'Authenticated',
  '未检测到 CLI / 未登录': 'CLI not found / not logged in',
  '待检测': 'Pending check',
  '× 未填 Key': '× No API Key',
  '× 地址无效': '× Invalid URL',
  '按凭据已启用的上游协议拉取模型': 'Fetch models using the upstream protocols enabled for this credential',
  '请先在上方勾选并填写至少一个上游协议':
    'Enable and fill at least one upstream protocol above first',
  '启用 1M 上下文窗口': 'Enable 1M context window',
  '生效节点': 'Target Nodes',
  '生效节点范围': 'Target node scope',
  '全部在线节点（默认）': 'All online nodes (default)',
  '指定节点': 'Specific nodes',
  '自动同步到全部在线节点；新增节点上线后无需再次配置。':
    'Automatically syncs to all online nodes; new nodes need no extra setup.',
  '当前暂无可用节点，保存后可随时回来绑定。':
    'No nodes available right now; you can come back and bind them after saving.',
  'CLI 就绪：{list}': 'CLI ready: {list}',
  '请先选择所属节点': 'Select a node first',
  '节点离线或暂不支持自动探测模型列表，仍可手动输入添加':
    'The node is offline or does not support automatic model discovery; you can still add models manually.',
  '已获取 {total} 个候选模型（新增 {added} 个），点击「+ 加入」固定到上方已选区':
    'Fetched {total} candidate models ({added} new); click "+ Add" to pin one to the selected list above',
  '候选模型已是最新（共 {total} 个）': 'Candidate models are up to date ({total} total)',
  '请选择订阅所在节点': 'Select the node hosting this subscription',
  '编辑节点订阅': 'Edit Node Subscription',
  '新增节点订阅': 'New Node Subscription',
  '登记本机或远端节点已登录的 CLI 订阅；节点离线时保留卡片并可随时删除':
    'Register a logged-in CLI subscription on a local or remote node; the card is kept while offline and can be deleted anytime',
  '例如：本机 Codex 订阅': 'e.g. Local Codex subscription',
  '所属节点': 'Node',
  '暂无已知节点': 'No known nodes',
  '节点离线（仍可预登记）': 'Node offline (you can still pre-register)',
  '绑定 Harness': 'Bound Harness',
  'CLI 就绪': 'CLI Ready',
  '未检测到': 'Not detected',
  '节点：{node}': 'Node: {node}',
  '请选择节点': 'Select a node',
  '输入模型 ID，如 gemini-2.5-pro / o3': 'Enter model ID, e.g. gemini-2.5-pro / o3',
  '仅固定保存已选模型；可点击「获取模型列表」勾选加入，或手动输入添加':
    'Only the selected models are pinned and saved; use "Fetch Models" to pick some, or add one manually',
  '移除模型 {model}': 'Remove model {model}',
  '暂无候选模型': 'No candidate models',
  '创建订阅': 'Create Subscription',
};

