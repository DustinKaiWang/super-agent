const LOOPBACK_HOSTNAMES = new Set([
  'localhost',
  '127.0.0.1',
  '[::1]',
  '::1',
]);

/**
 * Normalizes an Origin-like string to its canonical `scheme://host[:port]`.
 * Rejects credentials, paths, queries, hashes and non-HTTP(S) schemes so
 * tricked inputs such as `http://localhost@evil.com` or `http://localhost/x`
 * do not slip through.
 */
function normalizeHttpOrigin(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.pathname !== '/' && url.pathname !== '') return null;
  if (url.search !== '' || url.hash !== '') return null;
  return url.origin;
}

function normalizeExtraOrigins(extraAllowedOrigins?: string[]): Set<string> {
  const set = new Set<string>();
  if (!Array.isArray(extraAllowedOrigins)) return set;
  for (const entry of extraAllowedOrigins) {
    if (typeof entry !== 'string') continue;
    const normalized = normalizeHttpOrigin(entry.trim());
    if (normalized) set.add(normalized);
  }
  return set;
}

/**
 * Guard against cross-site browser CSRF / DNS rebinding.
 *
 * - Missing Origin (curl, node daemon, server-to-server) passes.
 * - `null` and `file://` pass for Electron packaged pages.
 * - Otherwise only loopback HTTP(S) origins or exact entries from
 *   `extraAllowedOrigins` are accepted.
 */
export function isAllowedOrigin(
  origin: string | undefined,
  extraAllowedOrigins?: string[],
): boolean {
  if (typeof origin !== 'string') return true;
  const trimmed = origin.trim();
  if (trimmed.length === 0) return true;

  const lower = trimmed.toLowerCase();
  if (lower === 'null') return true;
  if (lower.startsWith('file://') || lower === 'file:') return true;

  const normalized = normalizeHttpOrigin(trimmed);
  if (!normalized) return false;

  const url = new URL(normalized);
  if (LOOPBACK_HOSTNAMES.has(url.hostname.toLowerCase())) return true;

  return normalizeExtraOrigins(extraAllowedOrigins).has(normalized);
}

/**
 * Returns the value to echo in `Access-Control-Allow-Origin`, or null to
 * deny cross-origin access.
 */
export function resolveAllowedCorsOrigin(
  origin: string | undefined,
  extraAllowedOrigins?: string[],
): string | null {
  if (typeof origin !== 'string' || origin.trim().length === 0) return null;
  return isAllowedOrigin(origin, extraAllowedOrigins) ? origin : null;
}

function isValidPort(raw: string): boolean {
  if (!/^\d{1,5}$/.test(raw)) return false;
  const port = Number(raw);
  return port >= 1 && port <= 65535;
}

function normalizeIPv6(raw: string): string | null {
  try {
    const url = new URL(`http://[${raw}]/`);
    const hostname = url.hostname;
    if (!hostname.startsWith('[') || !hostname.endsWith(']')) return null;
    return hostname.slice(1, -1).toLowerCase();
  } catch {
    return null;
  }
}

function expandIPv6(ip: string): number[] | null {
  const halves = ip.split('::');
  if (halves.length > 2) return null;

  const parseGroups = (segment: string): number[] | null => {
    if (segment.length === 0) return [];
    const groups: number[] = [];
    for (const part of segment.split(':')) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
      groups.push(Number.parseInt(part, 16));
    }
    return groups;
  };

  if (halves.length === 2) {
    const left = parseGroups(halves[0] ?? '');
    const right = parseGroups(halves[1] ?? '');
    if (!left || !right) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    return [...left, ...new Array<number>(missing).fill(0), ...right];
  }

  const groups = parseGroups(ip);
  if (!groups || groups.length !== 8) return null;
  return groups;
}

function isPrivateIPv6(raw: string): boolean {
  const groups = expandIPv6(raw);
  if (!groups) return false;
  const first = groups[0] ?? 0;
  // fc00::/7 unique local addresses.
  if ((first & 0xfe00) === 0xfc00) return true;
  // fe80::/10 link-local addresses.
  if ((first & 0xffc0) === 0xfe80) return true;
  return false;
}

function parseIPv4(hostname: string): [number, number, number, number] | null {
  const parts = hostname.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return [octets[0] ?? 0, octets[1] ?? 0, octets[2] ?? 0, octets[3] ?? 0];
}

function isPrivateIPv4(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  return false;
}

function isValidHostnameLabel(hostname: string): boolean {
  if (hostname.length === 0 || hostname.length > 253) return false;
  return hostname
    .split('.')
    .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

function parseHostHeader(raw: string): { hostname: string } | null {
  const host = raw.trim();
  if (host.length === 0) return null;
  if (
    host.includes('@')
    || host.includes('/')
    || host.includes('\\')
    || /\s/.test(host)
  ) {
    return null;
  }

  if (host.startsWith('[')) {
    const match = /^\[([0-9a-fA-F:]+)\](?::(\d{1,5}))?$/.exec(host);
    if (!match) return null;
    const ipv6 = normalizeIPv6(match[1] ?? '');
    if (!ipv6) return null;
    const port = match[2];
    if (port !== undefined && !isValidPort(port)) return null;
    return { hostname: `[${ipv6}]` };
  }

  const colonCount = (host.match(/:/g) ?? []).length;
  if (colonCount > 1) return null;

  let hostname = host;
  if (colonCount === 1) {
    const idx = host.indexOf(':');
    hostname = host.slice(0, idx);
    const port = host.slice(idx + 1);
    if (!isValidPort(port)) return null;
  }

  hostname = hostname.toLowerCase();
  if (hostname.endsWith('.')) hostname = hostname.slice(0, -1);
  if (hostname.length === 0) return null;
  return { hostname };
}

/**
 * Validates the HTTP Host header used by the local control plane.
 *
 * With `allowLan` false only localhost / 127.0.0.1 / [::1] (any port) pass.
 * With `allowLan` true RFC1918 + link-local IPs and plain LAN hostnames are
 * also accepted, while public IPs and malformed hosts remain rejected.
 */
export function isAllowedHostHeader(
  host: string | undefined,
  allowLan = false,
): boolean {
  if (typeof host !== 'string') return false;
  const parsed = parseHostHeader(host);
  if (!parsed) return false;
  const { hostname } = parsed;

  if (hostname === 'localhost' || hostname === '127.0.0.1') return true;

  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    const inner = hostname.slice(1, -1);
    if (inner === '::1') return true;
    if (!allowLan) return false;
    return isPrivateIPv6(inner);
  }

  if (/^[0-9.]+$/.test(hostname) || /^0x[0-9a-f]+$/i.test(hostname)) {
    const octets = parseIPv4(hostname);
    if (!octets) return false;
    if (!allowLan) return false;
    return isPrivateIPv4(octets);
  }

  if (!allowLan) return false;
  return isValidHostnameLabel(hostname);
}
