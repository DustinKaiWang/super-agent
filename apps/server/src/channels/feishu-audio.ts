import { randomBytes } from 'node:crypto';
import { OggOpusDecoder } from 'ogg-opus-decoder';

/** Maximum accepted OGG/Opus input size (10 MB). */
export const FEISHU_AUDIO_MAX_BYTES = 10 * 1024 * 1024;
/** Feishu built-in speech recognition only supports audio up to 60 seconds. */
export const FEISHU_ASR_MAX_DURATION_MS = 60_000;
/** Target sample rate for Feishu `speech_to_text` PCM uploads. */
export const FEISHU_PCM_SAMPLE_RATE = 16_000;
/** Guard against maliciously long / corrupted streams expanding in memory. */
export const FEISHU_MAX_DECODED_DURATION_MS = 10 * 60 * 1000;
export const DEFAULT_OPENAI_ASR_MODEL = 'whisper-1';
export const DEFAULT_OPENAI_ASR_TIMEOUT_MS = 30_000;

const FEISHU_FILE_RECOGNIZE_URL =
  'https://open.feishu.cn/open-apis/speech_to_text/v1/speech/file_recognize';
const FEISHU_FILE_ID_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_';

/* ============================================================
   CONTENT PARSING
   ============================================================ */

export interface FeishuAudioContent {
  fileKey: string;
  durationMs: number | null;
}

/**
 * Parse a Feishu `audio` message content.
 *
 * `message_type === 'audio'` payloads look like
 * `{"file_key": "file_v2_xxx", "duration": 1000}` where `duration` is in ms.
 */
export function parseFeishuAudioContent(content: string): FeishuAudioContent | null {
  if (typeof content !== 'string' || !content.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as { file_key?: unknown; duration?: unknown };
  const fileKey = typeof record.file_key === 'string' ? record.file_key.trim() : '';
  if (!fileKey) return null;

  let durationMs: number | null = null;
  if (
    typeof record.duration === 'number' &&
    Number.isFinite(record.duration) &&
    record.duration >= 0
  ) {
    durationMs = Math.round(record.duration);
  } else if (typeof record.duration === 'string' && record.duration.trim()) {
    const numeric = Number(record.duration);
    if (Number.isFinite(numeric) && numeric >= 0) durationMs = Math.round(numeric);
  }
  return { fileKey, durationMs };
}

/* ============================================================
   PCM RESAMPLE / QUANTIZE
   ============================================================ */

function floatToPcm16(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const clamped = Math.max(-1, Math.min(1, value));
  if (clamped < 0) return Math.max(-32768, Math.round(clamped * 32768));
  return Math.min(32767, Math.round(clamped * 32767));
}

/**
 * Downmix multi-channel Float32 PCM to mono, linearly resample to 16 kHz,
 * and quantize to little-endian signed 16-bit PCM.
 */
export function resampleFloat32ToPcm16kMono(
  channelData: Float32Array[],
  inputSampleRate: number,
): Buffer {
  if (!Number.isFinite(inputSampleRate) || inputSampleRate <= 0) {
    throw new RangeError('inputSampleRate must be a positive finite number');
  }
  if (!Array.isArray(channelData) || channelData.length === 0) return Buffer.alloc(0);

  let frameCount = Number.POSITIVE_INFINITY;
  for (const channel of channelData) {
    if (!(channel instanceof Float32Array)) {
      throw new TypeError('channelData must contain Float32Array channels');
    }
    if (channel.length < frameCount) frameCount = channel.length;
  }
  if (!Number.isFinite(frameCount) || frameCount <= 0) return Buffer.alloc(0);

  const mono = new Float32Array(frameCount);
  if (channelData.length === 1) {
    mono.set(channelData[0]!);
  } else {
    const scale = 1 / channelData.length;
    for (let i = 0; i < frameCount; i += 1) {
      let sum = 0;
      for (let c = 0; c < channelData.length; c += 1) {
        sum += channelData[c]![i]!;
      }
      mono[i] = sum * scale;
    }
  }

  const outputLength = Math.round((frameCount * FEISHU_PCM_SAMPLE_RATE) / inputSampleRate);
  if (outputLength <= 0) return Buffer.alloc(0);

  const out = Buffer.alloc(outputLength * 2);
  const step = inputSampleRate / FEISHU_PCM_SAMPLE_RATE;
  for (let i = 0; i < outputLength; i += 1) {
    const srcPos = i * step;
    const index = Math.floor(srcPos);
    let sample: number;
    if (index >= frameCount - 1) {
      sample = mono[Math.min(index, frameCount - 1)]!;
    } else {
      const frac = srcPos - index;
      const current = mono[index]!;
      const next = mono[index + 1]!;
      sample = current + (next - current) * frac;
    }
    out.writeInt16LE(floatToPcm16(sample), i * 2);
  }
  return out;
}

/* ============================================================
   OGG/OPUS -> PCM DECODE
   ============================================================ */

/**
 * Decode an OGG/Opus buffer to 16 kHz 16-bit mono PCM using the pure-WASM
 * `ogg-opus-decoder` (no native addons / no Python).
 */
export async function decodeOggOpusToPcm16kMono(opusBytes: Uint8Array): Promise<Buffer> {
  if (!(opusBytes instanceof Uint8Array)) {
    throw new TypeError('opusBytes must be a Uint8Array');
  }
  if (opusBytes.byteLength === 0) {
    throw new Error('音频数据为空');
  }
  if (opusBytes.byteLength > FEISHU_AUDIO_MAX_BYTES) {
    throw new Error(
      `音频体积超过 ${FEISHU_AUDIO_MAX_BYTES / (1024 * 1024)}MB 上限，无法解码`,
    );
  }

  const decoder = new OggOpusDecoder();
  try {
    await decoder.ready;
    const decoded = await decoder.decodeFile(opusBytes);
    const sampleRate = decoded.sampleRate;
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
      throw new Error('解码得到无效采样率');
    }
    if (!decoded.samplesDecoded || decoded.samplesDecoded <= 0) {
      throw new Error('未解码出有效音频数据，可能不是有效的 OGG/Opus 文件');
    }
    const durationMs = (decoded.samplesDecoded / sampleRate) * 1000;
    if (!Number.isFinite(durationMs) || durationMs > FEISHU_MAX_DECODED_DURATION_MS) {
      throw new Error(
        `解码后音频时长超过 ${FEISHU_MAX_DECODED_DURATION_MS / 60_000} 分钟上限`,
      );
    }
    if (!Array.isArray(decoded.channelData) || decoded.channelData.length === 0) {
      throw new Error('未解码出有效声道数据');
    }
    return resampleFloat32ToPcm16kMono(decoded.channelData, sampleRate);
  } finally {
    decoder.free();
  }
}

/* ============================================================
   DUAL-ENGINE ASR
   ============================================================ */

export type FeishuAsrProvider = 'feishu' | 'openai' | 'off';

export type FeishuAudioTranscribeResult =
  | {
      ok: true;
      text: string;
      provider: 'feishu' | 'openai';
      durationMs: number | null;
    }
  | {
      ok: false;
      code: 'disabled' | 'too_long' | 'permission_denied' | 'decode_failed' | 'asr_failed' | 'empty';
      userMessage: string;
      detail?: string;
    };

export interface FeishuAudioTranscriptionInput {
  audioBytes: Uint8Array;
  durationMs?: number | null;
  fileName?: string;
}

export interface FeishuFileRecognizePayload {
  data: {
    speech: { speech: string };
    config: { file_id: string; format: string; engine_type: string };
  };
}

export interface FeishuFileRecognizeResponse {
  code?: number;
  msg?: string;
  data?: { recognition_text?: string };
  recognition_text?: string;
}

export interface FeishuSpeechRecognizer {
  fileRecognize?: (
    payload: FeishuFileRecognizePayload,
  ) => Promise<FeishuFileRecognizeResponse>;
}

export interface FeishuSpeechClientLike {
  speech_to_text?: {
    v1?: { speech?: FeishuSpeechRecognizer };
    speech?: FeishuSpeechRecognizer;
  };
  speechToText?: {
    v1?: { speech?: FeishuSpeechRecognizer };
    speech?: FeishuSpeechRecognizer;
  };
  request?: (
    payload: Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => Promise<FeishuFileRecognizeResponse>;
}

export interface TranscribeFeishuAudioOptions {
  provider?: FeishuAsrProvider;
  /** Injected Feishu SDK client (or mock). Required for provider `'feishu'`. */
  feishuClient?: FeishuSpeechClientLike;
  /** Base URL or full endpoint for the OpenAI-compatible transcriptions API. */
  asrApiUrl?: string;
  asrApiKey?: string;
  asrModel?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Override the OGG/Opus decoder for deterministic tests. */
  decodeAudio?: (audioBytes: Uint8Array) => Promise<Buffer>;
  /** Override the Feishu `file_id` generator for deterministic tests. */
  createFileId?: () => string | Promise<string>;
}

const MSG_DISABLED =
  '当前未开启语音转写，请在 Super Agent 设置 → 消息通道 中启用飞书语音识别或外部 ASR 接口。';
const MSG_DECODE_FAILED =
  '语音解码失败，无法转换为可识别的 PCM 音频，请重新发送语音或改用文字消息。';
const MSG_EMPTY = '未识别到有效语音内容，请重试或改用文字消息。';
const MSG_PERMISSION_DENIED_ACTION =
  '请在飞书开发者后台为应用开通 speech_to_text:speech 权限并重新发布应用版本后重试，或在设置中改用外部语音识别接口。';
const MSG_PERMISSION_DENIED = `飞书语音识别权限不足：${MSG_PERMISSION_DENIED_ACTION}`;
const MSG_EDITION_UNSUPPORTED_HINT =
  '可在设置中切换外部 ASR（如 Whisper / OpenAI 兼容 ASR）。';

function tooLongResult(durationMs: number): FeishuAudioTranscribeResult {
  const seconds = Math.max(1, Math.ceil(durationMs / 1000));
  return {
    ok: false,
    code: 'too_long',
    userMessage: `飞书自带语音识别仅支持 60 秒以内语音（当前约 ${seconds} 秒），可拆段发送或在设置中配置外部语音识别接口`,
  };
}

function generateFeishuFileId(): string {
  const bytes = randomBytes(16);
  let out = '';
  for (let i = 0; i < 16; i += 1) {
    out += FEISHU_FILE_ID_ALPHABET[bytes[i]! % FEISHU_FILE_ID_ALPHABET.length];
  }
  return out;
}

function truncateDetail(value: string, maxLen = 500): string {
  return value.length > maxLen ? `${value.slice(0, maxLen)}…` : value;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Extract the Feishu API response body from an Axios-style / SDK error.
 * `response.data` may be an object or a JSON string depending on the caller.
 */
function readErrorResponseData(record: Record<string, unknown>): Record<string, unknown> | undefined {
  const response = record.response;
  if (!response || typeof response !== 'object') return undefined;
  let data = (response as Record<string, unknown>).data;
  if (typeof data === 'string') {
    const trimmed = data.trim();
    if (!trimmed) return undefined;
    try {
      data = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    return data as Record<string, unknown>;
  }
  return undefined;
}

function readBusinessMessage(data: Record<string, unknown> | undefined): string | undefined {
  if (!data) return undefined;
  const errorField = data.error;
  const nestedError =
    errorField && typeof errorField === 'object' && !Array.isArray(errorField)
      ? (errorField as Record<string, unknown>)
      : undefined;
  const candidates = [
    data.msg,
    data.message,
    data.error_msg,
    typeof errorField === 'string' ? errorField : undefined,
    nestedError?.message,
    nestedError?.msg,
  ];
  for (const candidate of candidates) {
    const text = asNonEmptyString(candidate);
    if (text) return text;
  }
  return undefined;
}

function errorMessage(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    const record = err as Record<string, unknown>;
    // Prefer the real Feishu business message in the HTTP response body over
    // Axios's generic "Request failed with status code 400" message.
    const data = readErrorResponseData(record);
    const businessMessage = readBusinessMessage(data);
    if (businessMessage) return businessMessage;
    const directMsg = asNonEmptyString(record.msg);
    if (directMsg) return directMsg;
    const directError = record.error;
    if (directError && typeof directError === 'object' && !Array.isArray(directError)) {
      const nested = asNonEmptyString((directError as Record<string, unknown>).message)
        ?? asNonEmptyString((directError as Record<string, unknown>).msg);
      if (nested) return nested;
    }
    if (err instanceof Error) return err.message;
    const parts = [record.msg, record.message].filter(
      (v): v is string => typeof v === 'string' && v.length > 0,
    );
    if (parts.length > 0) return parts.join(' | ');
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

const AXIOS_GENERIC_ERROR_CODE = /^(?:ERR_|ECONN|ETIMEDOUT|EAI_|ENOTFOUND|EHOSTUNREACH|ECONNRESET)/i;

function normalizeBusinessCode(raw: unknown): number | string | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
    if (AXIOS_GENERIC_ERROR_CODE.test(trimmed)) return undefined;
    return trimmed;
  }
  return undefined;
}

function readErrorCode(err: unknown): number | string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const record = err as Record<string, unknown>;
  // Prefer Feishu's business code in `response.data.code`; Axios sets its own
  // `err.code` (e.g. "ERR_BAD_REQUEST") which must not shadow the real code.
  const data = readErrorResponseData(record);
  const responseCode = data ? normalizeBusinessCode(data.code) : undefined;
  if (responseCode !== undefined) return responseCode;
  const direct = normalizeBusinessCode(record.code);
  if (typeof direct === 'number') return direct;
  return undefined;
}

function formatFeishuErrorDetail(
  code: number | string | undefined,
  message: string | undefined,
): string {
  const parts: string[] = [];
  if (code !== undefined) parts.push(`code=${code}`);
  if (message) parts.push(`msg=${message}`);
  if (parts.length === 0) return '';
  return truncateDetail(parts.join(' '));
}

function buildCodeMsgSummary(
  code: number | string | undefined,
  message: string | undefined,
  maxMsgLen = 120,
): string {
  const parts: string[] = [];
  if (code !== undefined) parts.push(`code=${code}`);
  if (message) parts.push(`msg=${truncateDetail(message, maxMsgLen)}`);
  return parts.length > 0 ? `（${parts.join('，')}）` : '';
}

function permissionDeniedMessage(code: number | string | undefined): string {
  return code === undefined
    ? MSG_PERMISSION_DENIED
    : `飞书语音识别权限不足（错误码 code=${code}）：${MSG_PERMISSION_DENIED_ACTION}`;
}

function editionUnsupportedMessage(
  code: number | string | undefined,
  message?: string,
): string {
  const summary = buildCodeMsgSummary(code, message);
  return `当前飞书版本/套餐可能不支持官方语音识别接口${summary}，${MSG_EDITION_UNSUPPORTED_HINT}`;
}

/** Detect Feishu "no speech_to_text permission" responses. */
export function isFeishuSpeechPermissionError(
  code: number | string | undefined | null,
  message?: string | null,
): boolean {
  if (code !== undefined && code !== null) {
    const numeric = typeof code === 'string' ? Number(code) : code;
    if (numeric === 99991672) return true;
  }
  const text = message ?? '';
  return /speech_to_text/i.test(text) || /permission/i.test(text) || /权限/.test(text);
}

/** Detect Feishu edition/plan restrictions on the official speech recognition API. */
export function isFeishuSpeechEditionError(
  code: number | string | undefined | null,
  message?: string | null,
): boolean {
  const text = message ?? '';
  if (!text) return false;
  return /免费版|商业版|专业版|旗舰版|企业版|版本限制|版本不支持|套餐|额度|配额|quota|plan|edition|upgrade|free\s*tier|trial|未开通|不支持|not\s+(?:support|enabled|available)|unsupported|speech[_\s-]?to[_\s-]?text/i.test(
    text,
  );
}

type FeishuErrorKind = 'permission_denied' | 'edition_unsupported' | 'other';

function classifyFeishuError(
  code: number | string | undefined,
  message: string,
): FeishuErrorKind {
  const text = message ?? '';
  const numeric = code !== undefined ? Number(code) : Number.NaN;
  const explicitPermission =
    numeric === 99991672 ||
    /permission|权限|access\s*denied|unauthori[sz]ed|scope|授权/i.test(text);
  if (explicitPermission) return 'permission_denied';
  if (isFeishuSpeechEditionError(code, text)) return 'edition_unsupported';
  if (/speech_to_text/i.test(text)) return 'permission_denied';
  return 'other';
}

function findFileRecognize(
  client: FeishuSpeechClientLike,
): ((payload: FeishuFileRecognizePayload) => Promise<FeishuFileRecognizeResponse>) | undefined {
  const owners = [
    client.speech_to_text?.v1?.speech,
    client.speech_to_text?.speech,
    client.speechToText?.v1?.speech,
    client.speechToText?.speech,
  ];
  for (const owner of owners) {
    if (owner && typeof owner.fileRecognize === 'function') {
      return owner.fileRecognize.bind(owner);
    }
  }
  return undefined;
}

/** Resolve an OpenAI-compatible transcriptions endpoint from a base URL or full URL. */
export function resolveOpenAiTranscriptionsUrl(baseUrl: string): string {
  const trimmed = typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/, '') : '';
  if (!trimmed) return '';
  if (/\/audio\/transcriptions$/i.test(trimmed)) return trimmed;
  return `${trimmed}/audio/transcriptions`;
}

async function transcribeWithFeishu(
  input: FeishuAudioTranscriptionInput,
  options: TranscribeFeishuAudioOptions,
): Promise<FeishuAudioTranscribeResult> {
  const knownDurationMs =
    typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
      ? input.durationMs
      : null;
  if (knownDurationMs !== null && knownDurationMs > FEISHU_ASR_MAX_DURATION_MS) {
    return tooLongResult(knownDurationMs);
  }

  let pcm: Buffer;
  try {
    const decode = options.decodeAudio ?? decodeOggOpusToPcm16kMono;
    pcm = await decode(input.audioBytes);
  } catch (err) {
    return {
      ok: false,
      code: 'decode_failed',
      userMessage: MSG_DECODE_FAILED,
      detail: truncateDetail(errorMessage(err)),
    };
  }
  if (!Buffer.isBuffer(pcm) || pcm.byteLength === 0) {
    return {
      ok: false,
      code: 'decode_failed',
      userMessage: MSG_DECODE_FAILED,
      detail: 'decoded PCM is empty',
    };
  }

  const decodedDurationMs = (pcm.byteLength / 2 / FEISHU_PCM_SAMPLE_RATE) * 1000;
  if (decodedDurationMs > FEISHU_ASR_MAX_DURATION_MS) {
    return tooLongResult(Math.max(knownDurationMs ?? 0, decodedDurationMs));
  }

  const client = options.feishuClient;
  if (!client) {
    return {
      ok: false,
      code: 'asr_failed',
      userMessage: '飞书语音识别客户端未初始化，请检查飞书通道配置。',
    };
  }

  const fileId = await (options.createFileId ?? generateFeishuFileId)();
  const body = {
    speech: { speech: pcm.toString('base64') },
    config: { file_id: fileId, format: 'pcm', engine_type: '16k_auto' },
  };

  let response: FeishuFileRecognizeResponse;
  try {
    const fileRecognize = findFileRecognize(client);
    if (fileRecognize) {
      response = await fileRecognize({ data: body });
    } else if (typeof client.request === 'function') {
      response = await client.request({
        url: FEISHU_FILE_RECOGNIZE_URL,
        method: 'POST',
        data: body,
      });
    } else {
      return {
        ok: false,
        code: 'asr_failed',
        userMessage: '飞书语音识别客户端不支持语音识别接口，请升级飞书 SDK 或检查配置。',
      };
    }
  } catch (err) {
    const code = readErrorCode(err);
    const message = errorMessage(err);
    const detail = truncateDetail(formatFeishuErrorDetail(code, message));
    const kind = classifyFeishuError(code, message);
    if (kind === 'permission_denied') {
      return {
        ok: false,
        code: 'permission_denied',
        userMessage: permissionDeniedMessage(code),
        detail,
      };
    }
    if (kind === 'edition_unsupported') {
      return {
        ok: false,
        code: 'asr_failed',
        userMessage: editionUnsupportedMessage(code, message),
        detail,
      };
    }
    const summary = buildCodeMsgSummary(code, message);
    return {
      ok: false,
      code: 'asr_failed',
      userMessage: `飞书语音识别接口调用失败${summary}，请稍后重试或检查飞书应用配置。`,
      detail,
    };
  }

  if (!response || typeof response !== 'object') {
    return {
      ok: false,
      code: 'asr_failed',
      userMessage: '飞书语音识别接口返回了空响应。',
    };
  }
  const rawCode = normalizeBusinessCode(response.code);
  const code =
    typeof rawCode === 'number' ? rawCode : typeof rawCode === 'string' ? Number(rawCode) || 0 : 0;
  const msg = typeof response.msg === 'string' ? response.msg : '';
  if (code !== 0) {
    const detail = formatFeishuErrorDetail(code, msg || undefined);
    const kind = classifyFeishuError(code, msg);
    if (kind === 'permission_denied') {
      return {
        ok: false,
        code: 'permission_denied',
        userMessage: permissionDeniedMessage(code),
        detail,
      };
    }
    if (kind === 'edition_unsupported') {
      return {
        ok: false,
        code: 'asr_failed',
        userMessage: editionUnsupportedMessage(code, msg || undefined),
        detail,
      };
    }
    return {
      ok: false,
      code: 'asr_failed',
      userMessage: `飞书语音识别接口返回错误${buildCodeMsgSummary(code, msg || undefined)}，请稍后重试或检查飞书应用配置。`,
      detail,
    };
  }

  const rawText = response.data?.recognition_text ?? response.recognition_text ?? '';
  const text = typeof rawText === 'string' ? rawText.trim() : '';
  if (!text) {
    return { ok: false, code: 'empty', userMessage: MSG_EMPTY };
  }
  return {
    ok: true,
    text,
    provider: 'feishu',
    durationMs: knownDurationMs,
  };
}

async function transcribeWithOpenAi(
  input: FeishuAudioTranscriptionInput,
  options: TranscribeFeishuAudioOptions,
): Promise<FeishuAudioTranscribeResult> {
  const endpoint = resolveOpenAiTranscriptionsUrl(options.asrApiUrl ?? '');
  if (!endpoint) {
    return {
      ok: false,
      code: 'asr_failed',
      userMessage: '外部语音识别接口地址未配置，请在设置中填写 ASR 接口 URL。',
    };
  }
  const audioBytes = input.audioBytes;
  if (!(audioBytes instanceof Uint8Array) || audioBytes.byteLength === 0) {
    return {
      ok: false,
      code: 'asr_failed',
      userMessage: '音频数据为空，无法上传识别。',
    };
  }
  if (audioBytes.byteLength > FEISHU_AUDIO_MAX_BYTES) {
    return {
      ok: false,
      code: 'asr_failed',
      userMessage: `音频文件超过 ${FEISHU_AUDIO_MAX_BYTES / (1024 * 1024)}MB 上限，请缩短语音后重试。`,
    };
  }

  const model = options.asrModel?.trim() || DEFAULT_OPENAI_ASR_MODEL;
  const fileName = input.fileName?.trim() || 'audio.ogg';
  const form = new FormData();
  const blob = new Blob([audioBytes], { type: 'audio/ogg' });
  form.append('file', blob, fileName);
  form.append('model', model);

  const headers: Record<string, string> = {};
  const apiKey = options.asrApiKey?.trim();
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_OPENAI_ASR_TIMEOUT_MS;

  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const detail = truncateDetail(errorMessage(err));
    const timedOut =
      (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) ||
      /timeout|timed out|aborted/i.test(detail);
    return {
      ok: false,
      code: 'asr_failed',
      userMessage: timedOut
        ? `外部语音识别请求超时（${Math.round(timeoutMs / 1000)} 秒），请稍后重试。`
        : '外部语音识别接口请求失败，请检查网络与接口地址配置。',
      detail,
    };
  }

  let rawBody: string;
  try {
    rawBody = await response.text();
  } catch (err) {
    return {
      ok: false,
      code: 'asr_failed',
      userMessage: '读取外部语音识别响应失败，请稍后重试。',
      detail: truncateDetail(errorMessage(err)),
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      code: 'asr_failed',
      userMessage: `外部语音识别接口调用失败（HTTP ${response.status}），请检查接口地址、密钥与模型配置。`,
      detail: truncateDetail(rawBody || response.statusText || `HTTP ${response.status}`),
    };
  }

  let parsed: unknown;
  try {
    parsed = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    return {
      ok: false,
      code: 'asr_failed',
      userMessage: '外部语音识别接口返回了无法解析的响应。',
      detail: truncateDetail(rawBody),
    };
  }
  const rawText =
    parsed && typeof parsed === 'object'
      ? (parsed as { text?: unknown }).text
      : undefined;
  const text = typeof rawText === 'string' ? rawText.trim() : '';
  if (!text) {
    return { ok: false, code: 'empty', userMessage: MSG_EMPTY };
  }
  return {
    ok: true,
    text,
    provider: 'openai',
    durationMs:
      typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
        ? input.durationMs
        : null,
  };
}

/**
 * Transcribe an incoming Feishu voice message with either Feishu's built-in
 * speech recognition, an OpenAI-compatible external ASR endpoint, or disabled.
 */
export async function transcribeFeishuAudio(
  input: FeishuAudioTranscriptionInput,
  options: TranscribeFeishuAudioOptions = {},
): Promise<FeishuAudioTranscribeResult> {
  const provider = options.provider ?? 'feishu';
  if (provider === 'off') {
    return { ok: false, code: 'disabled', userMessage: MSG_DISABLED };
  }
  if (provider === 'openai') {
    return transcribeWithOpenAi(input, options);
  }
  return transcribeWithFeishu(input, options);
}
