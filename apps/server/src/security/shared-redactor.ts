/**
 * 进程级共享的 `SecretRedactor` 单例。
 *
 * 目标：让「真实 apiKey 绝不外泄」成为一条与调用点无关的兜底防线——错误消息、
 * HTTP 异常体、`session_events` 事件流只要经过 `error-format.ts` 的脱敏函数，
 * 就会自动用当前所有已解密的真实 Key 做替换，无需每个落库点各自注册。
 *
 * 同步时机：服务端启动后，以及每次凭据增删改后调用
 * `syncSharedSecretRedactor(...)`（见 `index.ts`）。
 */
import { createSecretRedactor, type SecretRedactor } from './secret-redactor.js';

let shared: SecretRedactor | null = null;

export function getSharedSecretRedactor(): SecretRedactor {
  if (!shared) shared = createSecretRedactor();
  return shared;
}

/** 用当前所有已解密的真实 Key 整体替换注册表（幂等）。 */
export function syncSharedSecretRedactor(secrets: Iterable<string>): void {
  getSharedSecretRedactor().replaceSecrets(secrets);
}
