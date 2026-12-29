import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  isAllowedHostHeader,
  isAllowedOrigin,
  resolveAllowedCorsOrigin,
} from '../src/security/origin-guard.ts';
import { createSecretRedactor } from '../src/security/secret-redactor.ts';
import { createSecretVault } from '../src/security/secret-vault.ts';

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'sa-security-core-'));
}

function withTempDir(fn: (dir: string) => void): void {
  const dir = makeTempDir();
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// secret-vault
// ---------------------------------------------------------------------------

test('secret-vault: encrypt/decrypt roundtrip with 64-hex env key', () => {
  withTempDir((dir) => {
    const key = randomBytes(32).toString('hex');
    const vault = createSecretVault({ dataDir: dir, envMasterKey: key });
    assert.equal(vault.keySource, 'env');

    const cipher = vault.encrypt('sk-live-secret-123456');
    assert.match(cipher, /^enc:v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
    assert.equal(vault.isEncrypted(cipher), true);
    assert.equal(vault.decrypt(cipher), 'sk-live-secret-123456');
    assert.ok(!cipher.includes('sk-live-secret-123456'));

    // Random 12-byte IV means identical plaintext yields different ciphertext.
    assert.notEqual(vault.encrypt('dup-value'), vault.encrypt('dup-value'));
  });
});

test('secret-vault: empty string, idempotent encrypt, legacy plaintext passthrough', () => {
  withTempDir((dir) => {
    const vault = createSecretVault({
      dataDir: dir,
      envMasterKey: 'arbitrary-master-passphrase',
    });
    assert.equal(vault.keySource, 'env');

    assert.equal(vault.encrypt(''), '');
    assert.equal(vault.decrypt(''), '');
    assert.equal(vault.isEncrypted(''), false);

    const cipher = vault.encrypt('hello-secret-value');
    assert.equal(vault.encrypt(cipher), cipher, 'already-encrypted must pass through');
    assert.equal(vault.encrypt(`${cipher}`), cipher);

    assert.equal(vault.decrypt('legacy-plaintext'), 'legacy-plaintext');
    assert.equal(vault.decrypt('sk-abc:with:colons'), 'sk-abc:with:colons');
    assert.equal(vault.isEncrypted('legacy-plaintext'), false);
  });
});

test('secret-vault: accepts 32-byte base64 key and derives sha256 from arbitrary strings', () => {
  withTempDir((dirA) => {
    withTempDir((dirB) => {
      const base64Key = randomBytes(32).toString('base64');
      const vaultA = createSecretVault({ dataDir: dirA, envMasterKey: base64Key });
      const vaultB = createSecretVault({ dataDir: dirB, envMasterKey: base64Key });
      const sealed = vaultA.encrypt('base64-cross-vault');
      assert.equal(vaultB.decrypt(sealed), 'base64-cross-vault');

      const derivedA = createSecretVault({
        dataDir: dirA,
        envMasterKey: 'same-arbitrary-passphrase',
      });
      const derivedB = createSecretVault({
        dataDir: dirB,
        envMasterKey: 'same-arbitrary-passphrase',
      });
      const derivedSealed = derivedA.encrypt('derived-cross-vault');
      assert.equal(derivedB.decrypt(derivedSealed), 'derived-cross-vault');

      const different = createSecretVault({
        dataDir: dirA,
        envMasterKey: 'different-arbitrary-passphrase',
      });
      assert.throws(() => different.decrypt(derivedSealed), /secret-vault: decrypt failed/);
    });
  });
});

test('secret-vault: reads SUPER_AGENT_MASTER_KEY env var and prefers env over file', () => {
  const prev = process.env.SUPER_AGENT_MASTER_KEY;
  withTempDir((dir) => {
    try {
      const fileVault = createSecretVault({ dataDir: dir });
      assert.equal(fileVault.keySource, 'file');
      const fileSealed = fileVault.encrypt('from-file-key');

      const envKey = randomBytes(32).toString('hex');
      process.env.SUPER_AGENT_MASTER_KEY = envKey;
      const envVault = createSecretVault({ dataDir: dir });
      assert.equal(envVault.keySource, 'env');
      const envSealed = envVault.encrypt('from-env-key');
      assert.equal(envVault.decrypt(envSealed), 'from-env-key');
      assert.throws(() => envVault.decrypt(fileSealed), /secret-vault: decrypt failed/);
    } finally {
      if (prev === undefined) delete process.env.SUPER_AGENT_MASTER_KEY;
      else process.env.SUPER_AGENT_MASTER_KEY = prev;
    }
  });
});

test('secret-vault: file key creation, 0600 permission and cross-restart persistence', () => {
  withTempDir((dir) => {
    const nestedDataDir = join(dir, 'data');
    const first = createSecretVault({ dataDir: nestedDataDir });
    assert.equal(first.keySource, 'file');

    const keyPath = join(nestedDataDir, '.master.key');
    assert.ok(existsSync(keyPath));
    const keyContents = readFileSync(keyPath, 'utf8').trim();
    assert.match(keyContents, /^[0-9a-f]{64}$/);
    if (process.platform !== 'win32') {
      assert.equal(statSync(keyPath).mode & 0o777, 0o600);
    }

    const sealed = first.encrypt('persisted-secret-value');

    const second = createSecretVault({ dataDir: nestedDataDir });
    assert.equal(second.keySource, 'file');
    assert.equal(second.decrypt(sealed), 'persisted-secret-value');
    assert.equal(
      readFileSync(keyPath, 'utf8').trim(),
      keyContents,
      'existing master key must be reused, not regenerated',
    );
  });
});

test('secret-vault: tampered ciphertext/authTag and malformed payloads throw clear errors', () => {
  withTempDir((dir) => {
    const vault = createSecretVault({
      dataDir: dir,
      envMasterKey: randomBytes(32).toString('hex'),
    });
    const sealed = vault.encrypt('top-secret-payload');
    const segments = sealed.split(':');
    assert.equal(segments.length, 5);

    const flipBase64Byte = (segment: string, mask: number): string => {
      const buf = Buffer.from(segment, 'base64');
      buf[0] = (buf[0] ?? 0) ^ mask;
      return buf.toString('base64');
    };

    const tamperedCiphertext = [
      segments[0],
      segments[1],
      segments[2],
      segments[3],
      flipBase64Byte(segments[4] ?? '', 0xff),
    ].join(':');
    assert.throws(() => vault.decrypt(tamperedCiphertext), /secret-vault: decrypt failed/);

    const tamperedTag = [
      segments[0],
      segments[1],
      segments[2],
      flipBase64Byte(segments[3] ?? '', 0x01),
      segments[4],
    ].join(':');
    assert.throws(() => vault.decrypt(tamperedTag), /secret-vault: decrypt failed/);

    assert.throws(() => vault.decrypt('enc:v1:only-two-parts'), /malformed/);
    assert.throws(() => vault.decrypt('enc:v1:AA==:AA==:AA=='), /malformed/);
    assert.throws(() => vault.decrypt('enc:v1:!!!:!!!:!!!'), /malformed/);
    assert.throws(() => vault.decrypt('enc:v1:'), /malformed/);
  });
});

test('secret-vault: refuses to generate .master.key when .master.key.safe exists', () => {
  const prev = process.env.SUPER_AGENT_MASTER_KEY;
  delete process.env.SUPER_AGENT_MASTER_KEY;
  withTempDir((dir) => {
    try {
      const safePath = join(dir, '.master.key.safe');
      const keyPath = join(dir, '.master.key');
      assert.throws(
        () =>
          createSecretVault({
            dataDir: dir,
            exists: (p) => p === safePath,
          }),
        /\.master\.key\.safe.*safeStorage.*SUPER_AGENT_MASTER_KEY/s,
      );
      assert.equal(existsSync(keyPath), false, 'must not silently generate .master.key');

      // Explicit env key still works even when .master.key.safe exists.
      const envVault = createSecretVault({
        dataDir: dir,
        envMasterKey: randomBytes(32).toString('hex'),
        exists: (p) => p === safePath,
      });
      assert.equal(envVault.keySource, 'env');
      assert.equal(existsSync(keyPath), false);

      // Without .master.key.safe, normal auto-generation proceeds unchanged.
      const generatedVault = createSecretVault({
        dataDir: dir,
        exists: (p) => existsSync(p),
      });
      assert.equal(generatedVault.keySource, 'file');
      assert.equal(existsSync(keyPath), true);
    } finally {
      if (prev === undefined) delete process.env.SUPER_AGENT_MASTER_KEY;
      else process.env.SUPER_AGENT_MASTER_KEY = prev;
    }
  });
});

// ---------------------------------------------------------------------------
// origin-guard
// ---------------------------------------------------------------------------

test('origin-guard: allows missing origin, null and file://', () => {
  assert.equal(isAllowedOrigin(undefined), true);
  assert.equal(isAllowedOrigin(''), true);
  assert.equal(isAllowedOrigin('null'), true);
  assert.equal(isAllowedOrigin('file://'), true);
  assert.equal(isAllowedOrigin('file:///C:/app/index.html'), true);
});

test('origin-guard: allows loopback origins on any port', () => {
  for (const origin of [
    'http://localhost',
    'http://localhost:3000',
    'http://localhost:5173',
    'https://localhost:8443',
    'http://127.0.0.1',
    'http://127.0.0.1:8787',
    'https://127.0.0.1:443',
    'http://[::1]',
    'http://[::1]:3000',
  ]) {
    assert.equal(isAllowedOrigin(origin), true, `expected allowed: ${origin}`);
  }
});

test('origin-guard: rejects external and spoofed origins', () => {
  for (const origin of [
    'https://evil.com',
    'http://evil.com:3000',
    'http://127.0.0.1.evil.com',
    'http://localhost.evil.com',
    'http://localhost@evil.com',
    'http://evil.com/localhost',
    'http://localhost/path',
    'http://localhost?x=1',
    'javascript:alert(1)',
    'data:text/html,<h1>hi</h1>',
    'ftp://localhost',
    'ws://localhost:3000',
    'not a url',
  ]) {
    assert.equal(isAllowedOrigin(origin), false, `expected blocked: ${origin}`);
  }
});

test('origin-guard: extraAllowedOrigins matches exact origin only', () => {
  const extra = [
    'https://console.example.com',
    'https://console.example.com/',
    'http://192.168.1.20:8080',
    'javascript:alert(1)',
    'not a url',
    'https://console.example.com/path',
  ];
  assert.equal(isAllowedOrigin('https://console.example.com', extra), true);
  assert.equal(isAllowedOrigin('https://console.example.com:8443', extra), false);
  assert.equal(isAllowedOrigin('http://console.example.com', extra), false);
  assert.equal(isAllowedOrigin('https://sub.console.example.com', extra), false);
  assert.equal(isAllowedOrigin('https://console.example.com.evil.com', extra), false);
  assert.equal(isAllowedOrigin('http://192.168.1.20:8080', extra), true);
  assert.equal(isAllowedOrigin('http://192.168.1.20:8081', extra), false);
  assert.equal(isAllowedOrigin('https://evil.com', extra), false);
});

test('origin-guard: Host header loopback-only by default', () => {
  for (const host of [
    'localhost',
    'localhost:3000',
    'LOCALHOST:5173',
    '127.0.0.1',
    '127.0.0.1:8787',
    '[::1]',
    '[::1]:3000',
    '[0:0:0:0:0:0:0:1]:3000',
  ]) {
    assert.equal(isAllowedHostHeader(host), true, `expected allowed host: ${host}`);
  }
  for (const host of [
    undefined,
    '',
    'evil.com',
    '127.0.0.1.evil.com',
    'localhost.evil.com',
    '10.0.0.5',
    '192.168.1.10:8080',
    '8.8.8.8',
    'localhost:99999',
    'localhost:',
    'localhost@evil.com',
    'http://localhost',
    'localhost/path',
    '2130706433',
    '0x7f000001',
  ]) {
    assert.equal(isAllowedHostHeader(host), false, `expected blocked host: ${String(host)}`);
  }
});

test('origin-guard: Host header allowLan accepts private/link-local IPs and LAN hostnames', () => {
  for (const host of [
    'localhost:3000',
    '127.0.0.1',
    '192.168.1.10:8080',
    '10.0.0.5',
    '172.16.0.1',
    '172.31.255.254',
    '169.254.10.20',
    'my-desktop.local',
    'DESKTOP-ABC123:8080',
    '[::1]:3000',
    '[fe80::1]:3000',
    '[fd00::1]',
  ]) {
    assert.equal(isAllowedHostHeader(host, true), true, `expected LAN host: ${host}`);
  }
  for (const host of [
    '8.8.8.8',
    '172.32.0.1',
    '172.15.0.1',
    '11.0.0.1',
    '127.0.0.2',
    'evil host',
    'localhost:abc',
    '2130706433',
    '0x7f000001',
  ]) {
    assert.equal(isAllowedHostHeader(host, true), false, `expected blocked LAN host: ${host}`);
  }
});

test('origin-guard: resolveAllowedCorsOrigin echoes allowed origin and rejects others', () => {
  assert.equal(
    resolveAllowedCorsOrigin('http://localhost:5173'),
    'http://localhost:5173',
  );
  assert.equal(
    resolveAllowedCorsOrigin('https://app.example.com', ['https://app.example.com']),
    'https://app.example.com',
  );
  assert.equal(resolveAllowedCorsOrigin('https://evil.com'), null);
  assert.equal(resolveAllowedCorsOrigin('https://evil.com', ['https://app.example.com']), null);
  assert.equal(resolveAllowedCorsOrigin(undefined), null);
  assert.equal(resolveAllowedCorsOrigin(''), null);
});

// ---------------------------------------------------------------------------
// secret-redactor
// ---------------------------------------------------------------------------

test('secret-redactor: replaces registered real secrets, longest-first', () => {
  const redactor = createSecretRedactor();
  const secret = 'super-real-token-ABCDEFG123';
  redactor.registerSecret(secret);

  const redacted = redactor.redactText(
    `request failed key=${secret} duplicate=${secret}`,
  );
  assert.equal(redacted, 'request failed key=[REDACTED] duplicate=[REDACTED]');
  assert.ok(!redacted.includes(secret));

  redactor.registerSecret('abcdefgh12345678');
  redactor.registerSecret('abcdefgh12345678-longer');
  assert.equal(
    redactor.redactText('value=abcdefgh12345678-longer'),
    'value=[REDACTED]',
  );

  redactor.registerSecret('short');
  assert.equal(redactor.redactText('a short value'), 'a short value');
});

test('secret-redactor: unregisterSecret and replaceSecrets update registry', () => {
  const redactor = createSecretRedactor();
  const first = 'plain-internal-secret-value';
  const second = 'another-secret-value-123';
  const third = 'third-secret-value-456';

  redactor.registerSecret(first);
  assert.equal(redactor.redactText(`k=${first}`), 'k=[REDACTED]');

  redactor.unregisterSecret(first);
  assert.equal(redactor.redactText(`k=${first}`), `k=${first}`);

  redactor.replaceSecrets([second, third]);
  assert.equal(redactor.redactText(`k=${first}`), `k=${first}`);
  assert.equal(redactor.redactText(`a=${second} b=${third}`), 'a=[REDACTED] b=[REDACTED]');
});

test('secret-redactor: preserves already-masked values in plain and header text', () => {
  const redactor = createSecretRedactor();
  for (const masked of ['oc_s••••ok1Y', 'sk-••••1234']) {
    assert.equal(redactor.redactText(`masked=${masked}`), `masked=${masked}`);
    assert.equal(redactor.redactText(`x-api-key: ${masked}`), `x-api-key: ${masked}`);
    assert.equal(
      redactor.redactText(`Authorization: Bearer ${masked}`),
      `Authorization: Bearer ${masked}`,
    );
  }
});

test('secret-redactor: redacts Authorization and x-api-key headers', () => {
  const redactor = createSecretRedactor();
  assert.equal(
    redactor.redactText('Authorization: Bearer abcdef1234567890'),
    'Authorization: Bearer [REDACTED]',
  );
  assert.equal(
    redactor.redactText('authorization: bearer shorttoken'),
    'authorization: bearer [REDACTED]',
  );
  assert.equal(
    redactor.redactText('x-api-key: abc43210'),
    'x-api-key: [REDACTED]',
  );
  assert.equal(
    redactor.redactText('X-API-Key: header-secret-value\nnext-line: ok'),
    'X-API-Key: [REDACTED]\nnext-line: ok',
  );

  const jsonText = JSON.stringify({
    headers: {
      Authorization: 'Bearer real-json-token-123',
      'x-api-key': 'json-api-key-value',
    },
  });
  const redactedJson = redactor.redactText(jsonText);
  assert.doesNotMatch(redactedJson, /real-json-token-123/);
  assert.doesNotMatch(redactedJson, /json-api-key-value/);
  const parsed = JSON.parse(redactedJson) as {
    headers: { Authorization: string; 'x-api-key': string };
  };
  assert.equal(parsed.headers.Authorization, '[REDACTED]');
  assert.equal(parsed.headers['x-api-key'], '[REDACTED]');
});

test('secret-redactor: fallback regex catches raw sk- and oc_s keys', () => {
  const redactor = createSecretRedactor();
  assert.equal(
    redactor.redactText('key1=sk-abcdefghijklmnop123456 key2=oc_sabcdefghijklmnop'),
    'key1=[REDACTED] key2=[REDACTED]',
  );
  // Too-short suffix should not be touched.
  assert.equal(redactor.redactText('sk-short'), 'sk-short');
  assert.equal(redactor.redactText('oc_sshort'), 'oc_sshort');

  const payload = JSON.stringify({
    token: 'sk-abcdefghijklmnop1234',
    list: ['oc_sabcdefghijklmn', 'plain'],
  });
  const redacted = redactor.redactText(payload);
  assert.deepEqual(JSON.parse(redacted), {
    token: '[REDACTED]',
    list: ['[REDACTED]', 'plain'],
  });
});

test('secret-redactor: redactUnknown recursively redacts objects/arrays without mutating input', () => {
  const redactor = createSecretRedactor();
  const secret = 'very-secret-token-98765';
  redactor.registerSecret(secret);

  const original = {
    a: `token=${secret}`,
    n: 42,
    b: true,
    empty: null,
    nested: {
      keys: ['sk-abcdefghijklmnop1234', 'oc_s••••ok1Y'],
      label: 'safe',
    },
  };
  const redacted = redactor.redactUnknown(original);

  assert.equal(redacted.a, 'token=[REDACTED]');
  assert.equal(redacted.n, 42);
  assert.equal(redacted.b, true);
  assert.equal(redacted.empty, null);
  assert.deepEqual(redacted.nested.keys, ['[REDACTED]', 'oc_s••••ok1Y']);
  assert.equal(redacted.nested.label, 'safe');
  assert.equal(original.a, `token=${secret}`, 'original object must not be mutated');
  assert.equal(original.nested.keys[0], 'sk-abcdefghijklmnop1234');

  const date = new Date('2025-01-01T00:00:00.000Z');
  assert.equal(redactor.redactUnknown(date), date);
  assert.equal(redactor.redactUnknown(undefined), undefined);
});

test('secret-redactor: redactUnknown handles circular references safely', () => {
  const redactor = createSecretRedactor();
  const secret = 'circular-secret-value-1';
  redactor.registerSecret(secret);

  const circular: Record<string, unknown> = {
    label: 'node',
    secret: `token=${secret}`,
  };
  circular.self = circular;
  circular.list = [circular];

  const redacted = redactor.redactUnknown(circular) as Record<string, unknown>;
  assert.notEqual(redacted, circular);
  assert.equal(redacted.self, redacted);
  assert.equal((redacted.list as unknown[])[0], redacted);
  assert.equal(redacted.label, 'node');
  assert.equal(redacted.secret, 'token=[REDACTED]');
  assert.equal(circular.secret, `token=${secret}`);
});
