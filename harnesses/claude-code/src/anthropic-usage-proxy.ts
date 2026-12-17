import http from 'node:http';
import https from 'node:https';

export interface NormalizeAnthropicUsageResult {
  adjusted: boolean;
  usage: Record<string, unknown>;
}

function readNonNegativeFinite(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value;
}

/**
 * Normalize an Anthropic-style `usage` object emitted by third-party relays.
 *
 * Some OpenAI-compatible relays copy `prompt_tokens` straight into
 * `input_tokens` while also reporting cache hits separately, double counting
 * cached tokens. Worse, after an auto-compaction some relays keep reporting a
 * stale `cache_read_input_tokens` that is physically impossible for the actual
 * request body, causing an endless auto-compaction loop.
 *
 * Official Anthropic responses (`input_tokens < cache_read_input_tokens` and a
 * plausible total) are returned untouched with `adjusted: false`.
 */
export function normalizeAnthropicUsage(
  usage: Record<string, unknown>,
  requestBodyBytes?: number,
): NormalizeAnthropicUsageResult {
  const rawInput = readNonNegativeFinite(usage.input_tokens);
  const rawCacheRead = readNonNegativeFinite(usage.cache_read_input_tokens);
  if (rawInput === null || rawCacheRead === null) {
    return { adjusted: false, usage };
  }

  let inputTokens = Math.round(rawInput);
  let cacheRead = Math.round(rawCacheRead);
  let adjusted = false;

  // Double-count fix: relay folded cached tokens into input_tokens.
  if (cacheRead > 0 && inputTokens >= cacheRead) {
    const next = Math.max(1, inputTokens - cacheRead);
    if (next !== inputTokens) {
      inputTokens = next;
      adjusted = true;
    }
  }

  // Physical plausibility cap: stale cache figure from a pre-compaction
  // context cannot exceed what the actual request body could contain.
  const bodyBytes = readNonNegativeFinite(requestBodyBytes);
  if (bodyBytes !== null && bodyBytes > 0) {
    const maxPlausibleTotal = Math.max(8192, Math.ceil(bodyBytes / 1.6) + 12000);
    const total = inputTokens + cacheRead;
    if (total > maxPlausibleTotal) {
      const excess = total - maxPlausibleTotal;
      const cacheReduction = Math.min(cacheRead, excess);
      cacheRead -= cacheReduction;
      let remaining = excess - cacheReduction;
      if (remaining > 0) {
        const inputReduction = Math.min(Math.max(0, inputTokens - 1), remaining);
        inputTokens -= inputReduction;
        remaining -= inputReduction;
      }
      cacheRead = Math.max(0, cacheRead);
      inputTokens = Math.max(1, inputTokens);
      adjusted = true;
    }
  }

  if (!adjusted) {
    return { adjusted: false, usage };
  }

  return {
    adjusted: true,
    usage: {
      ...usage,
      input_tokens: inputTokens,
      cache_read_input_tokens: cacheRead,
    },
  };
}

export interface StartAnthropicUsageProxyOptions {
  upstreamBaseUrl: string;
  onAdjusted?: (info: {
    kind: 'message_start' | 'message_delta' | 'json';
    before: { input_tokens: unknown; cache_read_input_tokens: unknown };
    after: { input_tokens: unknown; cache_read_input_tokens: unknown };
    requestBodyBytes: number;
  }) => void;
}

export interface AnthropicUsageProxy {
  baseUrl: string;
  close(): Promise<void>;
}

function parseUpstreamUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid ANTHROPIC_BASE_URL: ${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported ANTHROPIC_BASE_URL protocol: ${parsed.protocol}`);
  }
  return parsed;
}

function joinUpstreamPath(base: URL, incomingUrl: string): URL {
  const target = new URL(incomingUrl, base);
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error(`Unsupported request protocol: ${target.protocol}`);
  }
  // Keep the configured base path prefix (e.g. relay mounted under /api).
  const basePath = base.pathname.replace(/\/+$/, '');
  if (basePath && !target.pathname.startsWith(basePath)) {
    target.pathname = `${basePath}${target.pathname.startsWith('/') ? '' : '/'}${target.pathname}`;
  }
  return target;
}

function rewriteSseFrame(
  frame: string,
  requestBodyBytes: number,
  onAdjusted: StartAnthropicUsageProxyOptions['onAdjusted'],
): string {
  const match = frame.match(/^data:\s*(.*)$/m);
  if (!match) return frame;
  const payloadRaw = match[1].trim();
  if (!payloadRaw || payloadRaw === '[DONE]') return frame;

  let payload: Record<string, unknown>;
  try {
    const parsed = JSON.parse(payloadRaw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return frame;
    payload = parsed as Record<string, unknown>;
  } catch {
    return frame;
  }

  const type = payload.type;
  let usage: Record<string, unknown> | undefined;
  let kind: 'message_start' | 'message_delta' | null = null;
  if (type === 'message_start' && payload.message && typeof payload.message === 'object') {
    const message = payload.message as Record<string, unknown>;
    if (message.usage && typeof message.usage === 'object') {
      usage = message.usage as Record<string, unknown>;
      kind = 'message_start';
    }
  } else if (type === 'message_delta' && payload.usage && typeof payload.usage === 'object') {
    usage = payload.usage as Record<string, unknown>;
    kind = 'message_delta';
  }
  if (!usage || !kind) return frame;

  const { adjusted, usage: normalized } = normalizeAnthropicUsage(usage, requestBodyBytes);
  if (!adjusted) return frame;
  onAdjusted?.({
    kind,
    before: {
      input_tokens: usage.input_tokens,
      cache_read_input_tokens: usage.cache_read_input_tokens,
    },
    after: {
      input_tokens: normalized.input_tokens,
      cache_read_input_tokens: normalized.cache_read_input_tokens,
    },
    requestBodyBytes,
  });

  if (kind === 'message_start') {
    const message = payload.message as Record<string, unknown>;
    payload.message = { ...message, usage: normalized };
  } else {
    payload.usage = normalized;
  }
  return frame.replace(/^data:\s*.*$/m, `data: ${JSON.stringify(payload)}`);
}

function rewriteJsonBody(
  body: string,
  requestBodyBytes: number,
  onAdjusted: StartAnthropicUsageProxyOptions['onAdjusted'],
): string {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return body;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return body;
  const obj = payload as Record<string, unknown>;
  if (!obj.usage || typeof obj.usage !== 'object') return body;
  const usage = obj.usage as Record<string, unknown>;
  const { adjusted, usage: normalized } = normalizeAnthropicUsage(usage, requestBodyBytes);
  if (!adjusted) return body;
  onAdjusted?.({
    kind: 'json',
    before: {
      input_tokens: usage.input_tokens,
      cache_read_input_tokens: usage.cache_read_input_tokens,
    },
    after: {
      input_tokens: normalized.input_tokens,
      cache_read_input_tokens: normalized.cache_read_input_tokens,
    },
    requestBodyBytes,
  });
  return JSON.stringify({ ...obj, usage: normalized });
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'content-length',
  // Request uncompressed bodies so JSON/SSE can be inspected and rewritten.
  'accept-encoding',
]);

function filterHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP_HEADERS.has(key.toLowerCase())) continue;
    out[key] = value;
  }
  return out;
}

export async function startAnthropicUsageProxy(
  options: StartAnthropicUsageProxyOptions,
): Promise<AnthropicUsageProxy> {
  const upstreamBase = parseUpstreamUrl(options.upstreamBaseUrl);

  const sockets = new Set<import('node:net').Socket>();
  const upstreamRequests = new Set<http.ClientRequest>();

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    let requestBodyBytes = 0;

    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      // Count bytes actually sent on the wire (handles chunked requests).
      requestBodyBytes += chunk.length;
    });

    req.on('error', () => {
      if (!res.headersSent) res.writeHead(400).end();
    });

    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const decodedBodyBytes = requestBodyBytes;

      let target: URL;
      try {
        target = joinUpstreamPath(upstreamBase, req.url ?? '/');
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' }).end(
          JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Invalid proxy target URL' } }),
        );
        return;
      }

      const headers: http.OutgoingHttpHeaders = {
        ...filterHeaders(req.headers),
        host: target.host,
      };
      if (body.length > 0 || req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
        headers['content-length'] = String(body.length);
      }

      const transport = target.protocol === 'https:' ? https : http;
      const upstreamReq = transport.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || (target.protocol === 'https:' ? 443 : 80),
          method: req.method,
          path: `${target.pathname}${target.search}`,
          headers,
        },
        (upstreamRes) => {
          const statusCode = upstreamRes.statusCode ?? 502;
          const responseHeaders: http.OutgoingHttpHeaders = { ...filterHeaders(upstreamRes.headers) };
          const contentType = String(upstreamRes.headers['content-type'] ?? '').toLowerCase();

          if (contentType.includes('text/event-stream')) {
            responseHeaders['cache-control'] = 'no-cache';
            responseHeaders['x-accel-buffering'] = 'no';
            res.writeHead(statusCode, responseHeaders);
            res.flushHeaders?.();
            upstreamRes.setEncoding('utf8');

            let buffer = '';
            upstreamRes.on('data', (chunk: string) => {
              buffer += chunk;
              // SSE frames terminate with a blank line (\r?\n\r?\n).
              let match: RegExpExecArray | null;
              const frameSeparator = /\r?\n\r?\n/;
              while ((match = frameSeparator.exec(buffer)) !== null) {
                if (match.index < 0) break;
                const frameEnd = match.index + match[0].length;
                const frame = buffer.slice(0, frameEnd);
                buffer = buffer.slice(frameEnd);
                res.write(rewriteSseFrame(frame, decodedBodyBytes, options.onAdjusted));
              }
            });
            upstreamRes.on('end', () => {
              if (buffer.length > 0) {
                res.write(rewriteSseFrame(buffer, decodedBodyBytes, options.onAdjusted));
                buffer = '';
              }
              if (!res.writableEnded) res.end();
            });
            upstreamRes.on('error', () => {
              if (!res.writableEnded) res.end();
            });
            return;
          }

          if (contentType.includes('application/json')) {
            const resChunks: Buffer[] = [];
            upstreamRes.on('data', (chunk: Buffer) => resChunks.push(chunk));
            upstreamRes.on('end', () => {
              const raw = Buffer.concat(resChunks);
              const rewritten = rewriteJsonBody(raw.toString('utf8'), decodedBodyBytes, options.onAdjusted);
              const outBuf = Buffer.from(rewritten, 'utf8');
              responseHeaders['content-length'] = String(outBuf.length);
              res.writeHead(statusCode, responseHeaders);
              res.end(outBuf);
            });
            upstreamRes.on('error', () => {
              if (!res.headersSent) res.writeHead(502);
              if (!res.writableEnded) res.end();
            });
            return;
          }

          // Any other response: stream through untouched.
          res.writeHead(statusCode, responseHeaders);
          upstreamRes.pipe(res);
        },
      );
      upstreamRequests.add(upstreamReq);

      upstreamReq.on('error', () => {
        upstreamRequests.delete(upstreamReq);
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'application/json' }).end(
            JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'Upstream request failed' } }),
          );
        } else if (!res.writableEnded) {
          res.end();
        }
      });
      upstreamReq.on('close', () => {
        upstreamRequests.delete(upstreamReq);
      });

      // Propagate client abort to the upstream request.
      res.on('close', () => {
        if (!res.writableEnded) upstreamReq.destroy();
      });

      if (body.length > 0) upstreamReq.write(body);
      upstreamReq.end();
    });
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Failed to bind Anthropic usage proxy to 127.0.0.1');
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close(): Promise<void> {
      for (const req of upstreamRequests) {
        try {
          req.destroy();
        } catch {
          // ignore
        }
      }
      upstreamRequests.clear();
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      sockets.clear();
      return new Promise<void>((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
