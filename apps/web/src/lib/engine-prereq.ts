import type { HarnessMode } from '@super-agent/protocol';

/** Concise SDK-mode prerequisite shown while configuring a harness/model. */
const SDK_PREREQ_HINTS: Record<string, string> = {
  'claude-code':
    '独立隔离凭据（不与本机 ~/.claude 订阅冲突）；需目标节点安装外部 @anthropic-ai/claude-code CLI（Linux 节点镜像已预装）',
  codex:
    '独立隔离凭据（不与本机 ~/.codex 订阅冲突）；需目标节点安装外部 @openai/codex CLI（Linux 节点镜像已预装）',
  pi: '已内置纯 Node SDK，独立隔离凭据，无需安装外部 CLI；支持 Anthropic / OpenAI Chat / Responses 多协议凭据',
  'grok-build':
    '需目标节点安装 Grok Build CLI（macOS/Linux: curl -fsSL https://x.ai/cli/install.sh | bash；Windows: irm https://x.ai/cli/install.ps1 | iex；或 npm i -g @xai-official/grok），并执行 grok login 或配置 OpenAI 兼容 API Key',
};

/** CLI-mode prerequisite: reuses the node's local CLI subscription login. */
const CLI_PREREQ_HINT = '复用本机 CLI 订阅登录态（无需独立凭据；目标节点需已安装并登录对应 CLI）';

/** Engines locked to CLI mode that carry their own install/login/API-key hint. */
const CLI_OVERRIDE_HINTS: Record<string, string> = {
  'grok-build': SDK_PREREQ_HINTS['grok-build'],
};

/**
 * One-line prerequisite hint for `(adapterId, mode)`.
 * Returns an empty string when the engine declares no known requirement.
 */
export function enginePrereqHint(adapterId: string, mode?: HarnessMode | string): string {
  const id = String(adapterId ?? '').trim().toLowerCase();
  if (!id) return '';
  if (mode === 'cli') return CLI_OVERRIDE_HINTS[id] ?? CLI_PREREQ_HINT;
  return SDK_PREREQ_HINTS[id] ?? '';
}
