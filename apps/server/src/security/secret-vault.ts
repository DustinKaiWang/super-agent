import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto';
import { join } from 'node:path';

const ENC_PREFIX = 'enc:v1:';
const SCHEME = 'enc';
const VERSION = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const MASTER_KEY_FILE = '.master.key';
const MASTER_KEY_SAFE_FILE = '.master.key.safe';
const MASTER_KEY_ENV = 'SUPER_AGENT_MASTER_KEY';

export interface SecretVaultOptions {
  dataDir: string;
  envMasterKey?: string;
  /** Optional filesystem existence check (defaults to `fs.existsSync`) for unit tests. */
  exists?: (path: string) => boolean;
}

export interface SecretVault {
  encrypt(plaintext: string): string;
  decrypt(value: string): string;
  isEncrypted(value: string): boolean;
  readonly keySource: 'env' | 'file';
}

function decodeBase64Key(candidate: string): Buffer | null {
  if (candidate.length === 0) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(candidate)) return null;
  const padded = candidate + '='.repeat((4 - (candidate.length % 4)) % 4);
  const decoded = Buffer.from(padded, 'base64');
  if (decoded.length !== KEY_BYTES) return null;
  if (decoded.toString('base64') !== padded) return null;
  return decoded;
}

/**
 * Accepts a 64-char hex key, a base64-encoded 32-byte key (standard or
 * url-safe), or derives a 32-byte key via sha256 from any other non-empty
 * string. Returns null for blank input so callers can fall back.
 */
function parseKeyMaterial(material: string): Buffer | null {
  const trimmed = material.trim();
  if (trimmed.length === 0) return null;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  const normalized = trimmed.replace(/-/g, '+').replace(/_/g, '/');
  const base64Key = decodeBase64Key(normalized);
  if (base64Key) return base64Key;
  return createHash('sha256').update(trimmed, 'utf8').digest();
}

function isErrnoWithCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object'
    && error !== null
    && (error as NodeJS.ErrnoException).code === code
  );
}

function loadFileMasterKey(
  dataDir: string,
  exists: (path: string) => boolean = existsSync,
): Buffer {
  const keyPath = join(dataDir, MASTER_KEY_FILE);
  const safeKeyPath = join(dataDir, MASTER_KEY_SAFE_FILE);

  if (!exists(keyPath)) {
    if (exists(safeKeyPath)) {
      throw new Error(
        `secret-vault: refusing to generate a new master key because "${safeKeyPath}" already exists (sealed by desktop safeStorage). Start via the desktop app or set ${MASTER_KEY_ENV} explicitly to avoid making existing ciphertexts undecryptable.`,
      );
    }
    mkdirSync(dataDir, { recursive: true });
    const generated = randomBytes(KEY_BYTES).toString('hex');
    try {
      writeFileSync(keyPath, generated, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
    } catch (error) {
      // Another process created the key concurrently; fall through and read it.
      if (!isErrnoWithCode(error, 'EEXIST')) throw error;
    }
  }

  const raw = readFileSync(keyPath, 'utf8');
  const key = parseKeyMaterial(raw);
  if (!key) {
    throw new Error(
      `secret-vault: master key file "${keyPath}" is empty or invalid`,
    );
  }

  try {
    chmodSync(keyPath, 0o600);
  } catch {
    // Windows and some filesystems do not support POSIX permissions.
  }

  return key;
}

function decodeStrictBase64(segment: string): Buffer | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(segment)) return null;
  if (segment.length % 4 === 1) return null;
  const padded = segment + '='.repeat((4 - (segment.length % 4)) % 4);
  const decoded = Buffer.from(padded, 'base64');
  if (decoded.toString('base64') !== padded) return null;
  return decoded;
}

export function createSecretVault(options: SecretVaultOptions): SecretVault {
  const envRaw = options.envMasterKey ?? process.env[MASTER_KEY_ENV];
  const envKey = typeof envRaw === 'string' ? parseKeyMaterial(envRaw) : null;

  const keySource: 'env' | 'file' = envKey ? 'env' : 'file';
  const key = envKey ?? loadFileMasterKey(options.dataDir, options.exists);

  const isEncrypted = (value: string): boolean =>
    typeof value === 'string' && value.startsWith(ENC_PREFIX);

  const encrypt = (plaintext: string): string => {
    if (plaintext === '') return '';
    // Idempotent: never double-encrypt an already sealed value.
    if (isEncrypted(plaintext)) return plaintext;

    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();
    return `${ENC_PREFIX}${iv.toString('base64')}:${authTag.toString('base64')}:${ciphertext.toString('base64')}`;
  };

  const decrypt = (value: string): string => {
    if (value === '') return '';
    // Legacy plaintext values pass through untouched.
    if (!isEncrypted(value)) return value;

    const segments = value.split(':');
    if (segments.length !== 5) {
      throw new Error(
        'secret-vault: malformed ciphertext (expected enc:v1:<iv>:<authTag>:<ciphertext>)',
      );
    }
    const [scheme, version, ivSegment = '', tagSegment = '', ciphertextSegment = ''] =
      segments;
    if (scheme !== SCHEME || version !== VERSION) {
      throw new Error(
        'secret-vault: unsupported ciphertext format (expected enc:v1:<iv>:<authTag>:<ciphertext>)',
      );
    }

    const iv = decodeStrictBase64(ivSegment);
    const authTag = decodeStrictBase64(tagSegment);
    const ciphertext = decodeStrictBase64(ciphertextSegment);
    if (!iv || !authTag || !ciphertext) {
      throw new Error(
        'secret-vault: malformed ciphertext (invalid base64 segment)',
      );
    }
    if (iv.length !== IV_BYTES) {
      throw new Error(
        `secret-vault: malformed ciphertext (expected ${IV_BYTES}-byte IV, got ${iv.length})`,
      );
    }
    if (authTag.length !== TAG_BYTES) {
      throw new Error(
        `secret-vault: malformed ciphertext (expected ${TAG_BYTES}-byte auth tag, got ${authTag.length})`,
      );
    }

    try {
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(authTag);
      const plaintext = Buffer.concat([
        decipher.update(ciphertext),
        decipher.final(),
      ]);
      return plaintext.toString('utf8');
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `secret-vault: decrypt failed (auth tag mismatch or corrupted ciphertext): ${reason}`,
      );
    }
  };

  return {
    encrypt,
    decrypt,
    isEncrypted,
    keySource,
  };
}
