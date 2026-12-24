import { adapterToCredentialProtocols } from '@super-agent/protocol';
import type { CredentialProtocol } from '@super-agent/protocol';

/**
 * Protocol mapping for web-only adapter ids not yet declared in the shared
 * protocol package. `pi` speaks every provider protocol the credential center
 * exposes (Anthropic Messages, OpenAI Chat Completions, OpenAI Responses).
 */
const WEB_ADAPTER_PROTOCOLS: Record<string, readonly CredentialProtocol[]> = {
  pi: ['anthropic', 'openai-chat', 'openai-responses'],
};

/** Credential protocols an adapter can be served with (web fallback aware). */
export function adapterCredentialProtocols(adapterId: string): readonly CredentialProtocol[] {
  const id = String(adapterId ?? '').trim();
  if (!id) return [];
  const webOverride = WEB_ADAPTER_PROTOCOLS[id];
  if (webOverride) return webOverride;
  return adapterToCredentialProtocols(id);
}
