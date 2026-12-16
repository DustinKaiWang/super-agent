import {
  ROUTING_POLICY_MAX_LENGTH,
  RoutingPolicySchema,
  emptyRoutingPolicy,
  type RoutingPolicy,
  type RoutingPolicySource,
} from '@super-agent/protocol';

export function parseRoutingPolicy(raw: string | null | undefined): RoutingPolicy {
  if (typeof raw !== 'string' || !raw.trim()) return emptyRoutingPolicy();
  try {
    const policy = RoutingPolicySchema.parse(JSON.parse(raw));
    if (policy.content.length > ROUTING_POLICY_MAX_LENGTH) return emptyRoutingPolicy();
    return policy;
  } catch {
    return emptyRoutingPolicy();
  }
}

export function applyRoutingPolicyUpdate(
  current: RoutingPolicy,
  input: { content: string; updatedBy?: RoutingPolicySource; reason?: string; now?: string },
): { policy: RoutingPolicy; changed: boolean } {
  const replaced = input.content.replace(/\r\n?/g, '\n').trimEnd();
  const normalized = replaced.trim() === '' ? '' : replaced;
  if (normalized.length > ROUTING_POLICY_MAX_LENGTH) {
    throw new Error(
      `模型与 Harness 调度策略长度为 ${normalized.length} 字符，超过上限 ${ROUTING_POLICY_MAX_LENGTH}`,
    );
  }
  if (normalized === current.content) return { policy: current, changed: false };

  return {
    policy: {
      ...current,
      content: normalized,
      previousContent: current.content,
      updatedAt: input.now ?? new Date().toISOString(),
      updatedBy: input.updatedBy ?? 'user',
      lastReason: (input.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 200),
    },
    changed: true,
  };
}

export function applyRoutingPolicyRevert(
  current: RoutingPolicy,
  now?: string,
): { policy: RoutingPolicy; changed: boolean } {
  if (current.previousContent.length > ROUTING_POLICY_MAX_LENGTH) {
    throw new Error(
      `上次策略内容长度为 ${current.previousContent.length} 字符，超过上限 ${ROUTING_POLICY_MAX_LENGTH}，无法撤回`,
    );
  }
  if (current.previousContent === current.content) {
    return { policy: current, changed: false };
  }

  return {
    policy: {
      ...current,
      content: current.previousContent,
      previousContent: current.content,
      updatedAt: now ?? new Date().toISOString(),
      updatedBy: 'user',
      lastReason: '撤回上次覆盖',
    },
    changed: true,
  };
}
