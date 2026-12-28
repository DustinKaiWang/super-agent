import { adapterToCredentialProtocols } from '@super-agent/protocol';
import type { CredentialProtocol } from '@super-agent/protocol';

/** Credential protocols an adapter can be served with. */
export function adapterCredentialProtocols(adapterId: string): readonly CredentialProtocol[] {
  const id = String(adapterId ?? '').trim();
  if (!id) return [];
  return adapterToCredentialProtocols(id);
}
