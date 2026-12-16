import {
  ROUTING_POLICY_MAX_LENGTH,
  RoutingPolicySchema,
  emptyRoutingPolicy,
  type RoutingPolicy,
  type RoutingPolicySource,
} from '@super-agent/protocol';

export function parseRoutingPolicy(raw: string | null | undefined): RoutingPolicy {
  if (!raw?.trim()) return emptyRoutingPolicy();
  try {
    return RoutingPolicySchema.parse(JSON.parse(raw));
  } catch {
    return emptyRoutingPolicy();
  }
}

export function applyRoutingPolicyUpdate(
  current: RoutingPolicy,
  input: { content: string; updatedBy?: RoutingPolicySource; reason?: string; now?: string },
): { policy: RoutingPolicy; changed: boolean } {
  const normalized = input.content.replace(/\r\n/g, '\n').trimEnd();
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
      lastReason: (input.reason ?? '').trim().slice(0, 200),
    },
    changed: true,
  };
}

export function applyRoutingPolicyRevert(
  current: RoutingPolicy,
  now?: string,
): { policy: RoutingPolicy; changed: boolean } {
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
