const REDACTED = '[REDACTED]';
const MIN_SECRET_LENGTH = 8;

export interface SecretRedactor {
  registerSecret(secret: string): void;
  unregisterSecret(secret: string): void;
  replaceSecrets(secrets: Iterable<string>): void;
  redactText(text: string): string;
  redactUnknown<T>(value: T): T;
}

/**
 * Values already masked for display (bullets/ellipsis/stars) or already
 * redacted must stay intact so we do not churn user-facing masks.
 */
function isMaskedValue(value: string): boolean {
  if (value === REDACTED) return true;
  if (value.includes('•') || value.includes('…')) return true;
  if (/\*{2,}/.test(value)) return true;
  return false;
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Creates a redactor for logs, error responses and event persistence.
 * Registered real secrets are replaced longest-first, followed by generic
 * header/API-key patterns as a safety net.
 */
export function createSecretRedactor(): SecretRedactor {
  const secrets = new Set<string>();
  let orderedSecrets: string[] = [];
  let dirty = true;

  const refreshOrdered = (): void => {
    if (!dirty) return;
    orderedSecrets = [...secrets].sort((a, b) => b.length - a.length);
    dirty = false;
  };

  const registerSecret = (secret: string): void => {
    if (typeof secret !== 'string') return;
    if (secret.length < MIN_SECRET_LENGTH) return;
    if (secrets.has(secret)) return;
    secrets.add(secret);
    dirty = true;
  };

  const unregisterSecret = (secret: string): void => {
    if (typeof secret !== 'string') return;
    if (!secrets.delete(secret)) return;
    dirty = true;
  };

  const replaceSecrets = (nextSecrets: Iterable<string>): void => {
    secrets.clear();
    dirty = true;
    for (const secret of nextSecrets) registerSecret(secret);
  };

  const redactText = (text: string): string => {
    if (typeof text !== 'string' || text.length === 0) return text;

    let result = text;
    refreshOrdered();
    for (const secret of orderedSecrets) {
      if (result.includes(secret)) {
        result = result.split(secret).join(REDACTED);
      }
    }

    // JSON-shaped headers: redact only the value, keeping quotes/JSON valid.
    result = result.replace(
      /("authorization"\s*:\s*")([^"]*)(")/gi,
      (match: string, prefix: string, value: string, suffix: string) => {
        if (value.length === 0 || isMaskedValue(value)) return match;
        return `${prefix}${REDACTED}${suffix}`;
      },
    );
    result = result.replace(
      /("x-api-key"\s*:\s*")([^"]*)(")/gi,
      (match: string, prefix: string, value: string, suffix: string) => {
        if (value.length === 0 || isMaskedValue(value)) return match;
        return `${prefix}${REDACTED}${suffix}`;
      },
    );

    // Plain-text headers.
    result = result.replace(
      /(\bauthorization\s*:\s*bearer\s+)([^\s"',;}\]]+)/gi,
      (match: string, prefix: string, token: string) => {
        if (isMaskedValue(token)) return match;
        return `${prefix}${REDACTED}`;
      },
    );
    result = result.replace(
      /(\bx-api-key\s*:\s*)([^\s"',;}\]]+)/gi,
      (match: string, prefix: string, token: string) => {
        if (isMaskedValue(token)) return match;
        return `${prefix}${REDACTED}`;
      },
    );

    // Common raw key formats (masked forms use bullets/stars so do not match).
    result = result.replace(/\bsk-[A-Za-z0-9_-]{16,}/g, REDACTED);
    result = result.replace(/\boc_s[A-Za-z0-9_-]{12,}/g, REDACTED);

    return result;
  };

  const redactValue = (
    value: unknown,
    seen: WeakMap<object, unknown>,
  ): unknown => {
    if (typeof value === 'string') return redactText(value);
    if (value === null || typeof value !== 'object') return value;
    if (seen.has(value)) return seen.get(value);

    if (Array.isArray(value)) {
      const copy: unknown[] = [];
      seen.set(value, copy);
      for (let i = 0; i < value.length; i += 1) {
        copy[i] = redactValue(value[i], seen);
      }
      return copy;
    }

    if (isPlainObject(value)) {
      const copy = Object.create(
        Object.getPrototypeOf(value),
      ) as Record<string, unknown>;
      seen.set(value, copy);
      for (const [key, nested] of Object.entries(value)) {
        copy[key] = redactValue(nested, seen);
      }
      return copy;
    }

    // Non-plain objects (Date, Buffer, class instances) stay untouched.
    return value;
  };

  const redactUnknown = <T>(value: T): T =>
    redactValue(value, new WeakMap<object, unknown>()) as T;

  return {
    registerSecret,
    unregisterSecret,
    replaceSecrets,
    redactText,
    redactUnknown,
  };
}
