import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OggOpusDecoder } from 'ogg-opus-decoder';
import {
  decodeOggOpusToPcm16kMono,
  FEISHU_ASR_MAX_DURATION_MS,
  FEISHU_AUDIO_MAX_BYTES,
  FEISHU_PCM_SAMPLE_RATE,
  isFeishuSpeechPermissionError,
  parseFeishuAudioContent,
  resampleFloat32ToPcm16kMono,
  resolveOpenAiTranscriptionsUrl,
  transcribeFeishuAudio,
} from './feishu-audio.js';
import type {
  FeishuFileRecognizePayload,
  FeishuSpeechClientLike,
} from './feishu-audio.js';

/* ============================================================
   parseFeishuAudioContent
   ============================================================ */

test('parseFeishuAudioContent parses file_key and duration in ms', () => {
  const parsed = parseFeishuAudioContent(
    JSON.stringify({ file_key: 'file_v2_abc123', duration: 1500 }),
  );
  assert.deepEqual(parsed, { fileKey: 'file_v2_abc123', durationMs: 1500 });
});

test('parseFeishuAudioContent tolerates missing/invalid optional duration', () => {
  assert.deepEqual(parseFeishuAudioContent('{"file_key":"fk"}'), {
    fileKey: 'fk',
    durationMs: null,
  });
  assert.deepEqual(parseFeishuAudioContent('{"file_key":"fk","duration":0}'), {
    fileKey: 'fk',
    durationMs: 0,
  });
  assert.deepEqual(parseFeishuAudioContent('{"file_key":"fk","duration":-5}'), {
    fileKey: 'fk',
    durationMs: null,
  });
  assert.deepEqual(parseFeishuAudioContent('{"file_key":"fk","duration":"2500"}'), {
    fileKey: 'fk',
    durationMs: 2500,
  });
  assert.deepEqual(parseFeishuAudioContent('{"file_key":"fk","duration":"abc"}'), {
    fileKey: 'fk',
    durationMs: null,
  });
});

test('parseFeishuAudioContent returns null on malformed payloads', () => {
  assert.equal(parseFeishuAudioContent(''), null);
  assert.equal(parseFeishuAudioContent('not json'), null);
  assert.equal(parseFeishuAudioContent('null'), null);
  assert.equal(parseFeishuAudioContent('{"duration":1000}'), null);
  assert.equal(parseFeishuAudioContent('{"file_key":"   "}'), null);
});

/* ============================================================
   resampleFloat32ToPcm16kMono
   ============================================================ */

test('resampleFloat32ToPcm16kMono downmixes 48k stereo to 16k mono Int16 PCM', () => {
  // 0.1s @ 48kHz => 1600 output samples @ 16kHz => 3200 bytes.
  const frames = 4800;
  const left = new Float32Array(frames).fill(0.25);
  const right = new Float32Array(frames).fill(0.75);
  const pcm = resampleFloat32ToPcm16kMono([left, right], 48000);

  assert.equal(pcm.byteLength, 1600 * 2);
  // Average of 0.25 and 0.75 is 0.5 -> round(0.5 * 32767) = 16384.
  const expected = Math.round(0.5 * 32767);
  for (let i = 0; i < 1600; i += 1) {
    assert.equal(pcm.readInt16LE(i * 2), expected);
  }
  assert.equal(pcm[0], expected & 0xff);
  assert.equal(pcm[1], (expected >> 8) & 0xff);
});

test('resampleFloat32ToPcm16kMono interpolates linearly with clamping', () => {
  // 8kHz -> 16kHz upsamples 3 input frames to 6 output frames.
  const input = new Float32Array([-1, 0, 1]);
  const pcm = resampleFloat32ToPcm16kMono([input], 8000);
  const samples: number[] = [];
  for (let offset = 0; offset < pcm.byteLength; offset += 2) {
    samples.push(pcm.readInt16LE(offset));
  }
  assert.deepEqual(samples, [-32768, -16384, 0, 16384, 32767, 32767]);
});

test('resampleFloat32ToPcm16kMono samples exact positions at 48kHz', () => {
  const input = new Float32Array([0, 0.2, 0.4, 0.6, 0.8, 1]);
  const pcm = resampleFloat32ToPcm16kMono([input], 48000);
  // 6 frames @ 48k -> 2 frames @ 16k, picking source indices 0 and 3.
  assert.equal(pcm.byteLength, 2 * 2);
  assert.equal(pcm.readInt16LE(0), 0);
  assert.equal(pcm.readInt16LE(2), Math.round(0.6 * 32767));
});

test('resampleFloat32ToPcm16kMono clamps out-of-range samples', () => {
  const input = new Float32Array([2, -2, 0]);
  const pcm = resampleFloat32ToPcm16kMono([input], 16000);
  assert.equal(pcm.byteLength, 6);
  assert.equal(pcm.readInt16LE(0), 32767);
  assert.equal(pcm.readInt16LE(2), -32768);
  assert.equal(pcm.readInt16LE(4), 0);
});

test('resampleFloat32ToPcm16kMono handles empty input and invalid rate', () => {
  assert.equal(resampleFloat32ToPcm16kMono([], 48000).byteLength, 0);
  assert.equal(resampleFloat32ToPcm16kMono([new Float32Array(0)], 48000).byteLength, 0);
  assert.throws(() => resampleFloat32ToPcm16kMono([new Float32Array(4)], 0), RangeError);
});

/* ============================================================
   decodeOggOpusToPcm16kMono / WASM availability
   ============================================================ */

test('ogg-opus-decoder WASM initializes and frees in Node ESM', async () => {
  const decoder = new OggOpusDecoder();
  await decoder.ready;
  decoder.free();
});

test('decodeOggOpusToPcm16kMono validates size and rejects invalid OGG data', async () => {
  await assert.rejects(() => decodeOggOpusToPcm16kMono(new Uint8Array(0)), /音频数据为空/);

  const oversized = new Uint8Array(FEISHU_AUDIO_MAX_BYTES + 1);
  await assert.rejects(() => decodeOggOpusToPcm16kMono(oversized), /10MB/);

  await assert.rejects(
    () => decodeOggOpusToPcm16kMono(new Uint8Array([1, 2, 3, 4, 5])),
    /未解码出有效音频数据/,
  );
});

/* ============================================================
   transcribeFeishuAudio: disabled / shared
   ============================================================ */

test('transcribeFeishuAudio returns disabled message when provider is off', async () => {
  let called = false;
  const result = await transcribeFeishuAudio(
    { audioBytes: new Uint8Array([1, 2, 3]), durationMs: 1000 },
    {
      provider: 'off',
      decodeAudio: async () => {
        called = true;
        return Buffer.alloc(0);
      },
      fetchImpl: (async () => {
        called = true;
        throw new Error('fetch should not be called');
      }) as unknown as typeof fetch,
    },
  );
  assert.equal(called, false);
  assert.deepEqual(result, {
    ok: false,
    code: 'disabled',
    userMessage:
      '当前未开启语音转写，请在 Super Agent 设置 → 消息通道 中启用飞书语音识别或外部 ASR 接口。',
  });
});

/* ============================================================
   transcribeFeishuAudio: feishu provider
   ============================================================ */

test('transcribeFeishuAudio (feishu) sends 16k PCM base64 and returns transcript', async () => {
  const pcm = Buffer.alloc(FEISHU_PCM_SAMPLE_RATE * 2); // 1 second of 16k mono PCM
  const calls: FeishuFileRecognizePayload[] = [];
  const client: FeishuSpeechClientLike = {
    speech_to_text: {
      v1: {
        speech: {
          fileRecognize: async (payload) => {
            calls.push(payload);
            return { code: 0, data: { recognition_text: '  你好世界  ' } };
          },
        },
      },
    },
  };

  const result = await transcribeFeishuAudio(
    { audioBytes: new Uint8Array([9, 8, 7]), durationMs: 1200 },
    {
      feishuClient: client,
      decodeAudio: async () => pcm,
      createFileId: () => 'Abc123_defGHI678',
    },
  );

  assert.deepEqual(result, {
    ok: true,
    text: '你好世界',
    provider: 'feishu',
    durationMs: 1200,
  });
  assert.equal(calls.length, 1);
  const data = calls[0]!.data;
  assert.equal(data.speech.speech, pcm.toString('base64'));
  assert.equal(data.config.file_id, 'Abc123_defGHI678');
  assert.match(data.config.file_id, /^[A-Za-z0-9_]{16}$/);
  assert.equal(data.config.format, 'pcm');
  assert.equal(data.config.engine_type, '16k_auto');
});

test('transcribeFeishuAudio (feishu) defaults provider to feishu and generates 16-char file_id', async () => {
  let seenFileId = '';
  const client: FeishuSpeechClientLike = {
    speech_to_text: {
      speech: {
        fileRecognize: async (payload) => {
          seenFileId = payload.data.config.file_id;
          return { code: 0, data: { recognition_text: 'ok' } };
        },
      },
    },
  };
  const result = await transcribeFeishuAudio(
    { audioBytes: new Uint8Array([1]), durationMs: 500 },
    { feishuClient: client, decodeAudio: async () => Buffer.alloc(320) },
  );
  assert.equal(result.ok, true);
  assert.match(seenFileId, /^[A-Za-z0-9_]{16}$/);
});

test('transcribeFeishuAudio (feishu) rejects known duration > 60s before decoding', async () => {
  let decoded = false;
  let called = false;
  const client: FeishuSpeechClientLike = {
    speech_to_text: {
      v1: {
        speech: {
          fileRecognize: async () => {
            called = true;
            return { code: 0, data: { recognition_text: 'should not happen' } };
          },
        },
      },
    },
  };
  const result = await transcribeFeishuAudio(
    { audioBytes: new Uint8Array([1, 2, 3]), durationMs: FEISHU_ASR_MAX_DURATION_MS + 1000 },
    {
      provider: 'feishu',
      feishuClient: client,
      decodeAudio: async () => {
        decoded = true;
        return Buffer.alloc(32);
      },
    },
  );
  assert.equal(decoded, false);
  assert.equal(called, false);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'too_long');
  assert.match(result.userMessage, /60 秒以内/);
  assert.match(result.userMessage, /当前约 61 秒/);
  assert.match(result.userMessage, /可拆段发送或在设置中配置外部语音识别接口/);
});

test('transcribeFeishuAudio (feishu) rejects decoded PCM longer than 60s', async () => {
  const pcm = Buffer.alloc((FEISHU_PCM_SAMPLE_RATE * 2 * 62)); // 62 seconds
  const result = await transcribeFeishuAudio(
    { audioBytes: new Uint8Array([1, 2, 3]), durationMs: null },
    {
      feishuClient: {
        speech_to_text: {
          v1: { speech: { fileRecognize: async () => ({ code: 0, data: { recognition_text: 'x' } }) } },
        },
      },
      decodeAudio: async () => pcm,
    },
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'too_long');
  assert.match(result.userMessage, /当前约 62 秒/);
});

test('transcribeFeishuAudio (feishu) maps 99991672 permission error to permission_denied', async () => {
  const client: FeishuSpeechClientLike = {
    speech_to_text: {
      v1: {
        speech: {
          fileRecognize: async () => ({
            code: 99991672,
            msg: 'permission denied',
          }),
        },
      },
    },
  };
  const result = await transcribeFeishuAudio(
    { audioBytes: new Uint8Array([1]), durationMs: 1000 },
    { feishuClient: client, decodeAudio: async () => Buffer.alloc(64) },
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'permission_denied');
  assert.match(result.userMessage, /speech_to_text:speech/);
  assert.match(result.userMessage, /开通/);
  assert.match(result.userMessage, /发布/);
  assert.equal(result.detail?.includes('99991672'), true);
});

test('transcribeFeishuAudio (feishu) maps thrown permission error to permission_denied', async () => {
  const client: FeishuSpeechClientLike = {
    speech_to_text: {
      v1: {
        speech: {
          fileRecognize: async () => {
            const err = new Error('speech_to_text permission denied') as Error & { code?: number };
            err.code = 99991672;
            throw err;
          },
        },
      },
    },
  };
  const result = await transcribeFeishuAudio(
    { audioBytes: new Uint8Array([1]), durationMs: 1000 },
    { feishuClient: client, decodeAudio: async () => Buffer.alloc(64) },
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'permission_denied');
  assert.equal(isFeishuSpeechPermissionError('99991672', ''), true);
});

function createAxiosError(responseData: unknown): Error & {
  code: string;
  response: { status: number; data: unknown };
} {
  const err = new Error('Request failed with status code 400') as Error & {
    code: string;
    response: { status: number; data: unknown };
  };
  err.name = 'AxiosError';
  err.code = 'ERR_BAD_REQUEST';
  err.response = { status: 400, data: responseData };
  return err;
}

function createThrowingClient(err: unknown): FeishuSpeechClientLike {
  return {
    speech_to_text: {
      v1: {
        speech: {
          fileRecognize: async () => {
            throw err;
          },
        },
      },
    },
  };
}

test('transcribeFeishuAudio (feishu) unwraps AxiosError permission business code 99991672', async () => {
  const err = createAxiosError({
    code: 99991672,
    msg: 'Access denied. One of the following scopes is required: [speech_to_text:speech]',
  });
  const result = await transcribeFeishuAudio(
    { audioBytes: new Uint8Array([1]), durationMs: 1000 },
    {
      feishuClient: createThrowingClient(err),
      decodeAudio: async () => Buffer.alloc(64),
    },
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'permission_denied');
  assert.match(result.userMessage, /speech_to_text:speech/);
  assert.match(result.userMessage, /开通/);
  assert.match(result.userMessage, /发布/);
  assert.equal(result.userMessage.includes('99991672'), true);
  assert.match(result.detail ?? '', /code=99991672/);
  assert.match(result.detail ?? '', /Access denied/);
  assert.equal(result.detail?.includes('ERR_BAD_REQUEST'), false);
  assert.equal(result.detail?.includes('Request failed with status code 400'), false);
});

test('transcribeFeishuAudio (feishu) surfaces AxiosError edition restriction code and msg', async () => {
  const err = createAxiosError({
    code: 99991674,
    msg: '当前企业版本不支持语音识别服务，请升级套餐',
  });
  const result = await transcribeFeishuAudio(
    { audioBytes: new Uint8Array([1]), durationMs: 1000 },
    {
      feishuClient: createThrowingClient(err),
      decodeAudio: async () => Buffer.alloc(64),
    },
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'asr_failed');
  assert.match(result.userMessage, /外部 ASR/);
  assert.match(result.userMessage, /Whisper|OpenAI 兼容/);
  assert.equal(result.userMessage.includes('99991674'), true);
  assert.match(result.userMessage, /企业版本/);
  assert.match(result.detail ?? '', /code=99991674/);
  assert.match(result.detail ?? '', /当前企业版本不支持语音识别服务/);
  assert.equal(result.detail?.includes('ERR_BAD_REQUEST'), false);
  assert.equal(result.detail?.includes('Request failed with status code 400'), false);
});

test('transcribeFeishuAudio (feishu) preserves other AxiosError business codes over ERR_BAD_REQUEST', async () => {
  const err = createAxiosError(
    JSON.stringify({ code: '99992402', msg: 'field validation failed' }),
  );
  const result = await transcribeFeishuAudio(
    { audioBytes: new Uint8Array([1]), durationMs: 1000 },
    {
      feishuClient: createThrowingClient(err),
      decodeAudio: async () => Buffer.alloc(64),
    },
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'asr_failed');
  assert.equal(result.userMessage.includes('99992402'), true);
  assert.match(result.userMessage, /field validation failed/);
  assert.match(result.detail ?? '', /code=99992402/);
  assert.match(result.detail ?? '', /msg=field validation failed/);
  assert.equal(result.detail?.includes('ERR_BAD_REQUEST'), false);
  assert.equal(result.detail?.includes('Request failed with status code 400'), false);
});

test('transcribeFeishuAudio (feishu) maps edition restriction response to external ASR hint', async () => {
  const client: FeishuSpeechClientLike = {
    speech_to_text: {
      v1: {
        speech: {
          fileRecognize: async () => ({
            code: 99991674,
            msg: 'free edition quota exceeded, please upgrade plan',
          }),
        },
      },
    },
  };
  const result = await transcribeFeishuAudio(
    { audioBytes: new Uint8Array([1]), durationMs: 1000 },
    { feishuClient: client, decodeAudio: async () => Buffer.alloc(64) },
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'asr_failed');
  assert.match(result.userMessage, /外部 ASR/);
  assert.equal(result.userMessage.includes('99991674'), true);
  assert.match(result.userMessage, /free edition quota exceeded/);
});

test('transcribeFeishuAudio (feishu) uses client.request fallback when SDK method is unavailable', async () => {
  const requests: Array<Record<string, unknown>> = [];
  const client: FeishuSpeechClientLike = {
    request: async (payload) => {
      requests.push(payload);
      return { code: 0, data: { recognition_text: '来自 fallback' } };
    },
  };
  const result = await transcribeFeishuAudio(
    { audioBytes: new Uint8Array([1, 2]), durationMs: 800 },
    {
      feishuClient: client,
      decodeAudio: async () => Buffer.from([1, 2, 3, 4]),
      createFileId: () => 'abcDEF0123456789',
    },
  );
  assert.deepEqual(result, {
    ok: true,
    text: '来自 fallback',
    provider: 'feishu',
    durationMs: 800,
  });
  assert.equal(requests.length, 1);
  const req = requests[0]!;
  assert.equal(
    req.url,
    'https://open.feishu.cn/open-apis/speech_to_text/v1/speech/file_recognize',
  );
  assert.equal(req.method, 'POST');
  const data = req.data as {
    speech: { speech: string };
    config: { file_id: string; format: string; engine_type: string };
  };
  assert.equal(data.speech.speech, Buffer.from([1, 2, 3, 4]).toString('base64'));
  assert.equal(data.config.file_id, 'abcDEF0123456789');
  assert.equal(data.config.format, 'pcm');
  assert.equal(data.config.engine_type, '16k_auto');
});

test('transcribeFeishuAudio (feishu) returns decode_failed when decoding throws', async () => {
  let called = false;
  const result = await transcribeFeishuAudio(
    { audioBytes: new Uint8Array([1]), durationMs: 1000 },
    {
      feishuClient: {
        speech_to_text: {
          v1: {
            speech: {
              fileRecognize: async () => {
                called = true;
                return { code: 0, data: { recognition_text: 'x' } };
              },
            },
          },
        },
      },
      decodeAudio: async () => {
        throw new Error('bad opus stream');
      },
    },
  );
  assert.equal(called, false);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'decode_failed');
  assert.match(result.userMessage, /语音解码失败/);
  assert.match(result.detail ?? '', /bad opus stream/);
});

test('transcribeFeishuAudio (feishu) returns empty when recognition_text is blank', async () => {
  const result = await transcribeFeishuAudio(
    { audioBytes: new Uint8Array([1]), durationMs: 1000 },
    {
      feishuClient: {
        speech_to_text: {
          v1: { speech: { fileRecognize: async () => ({ code: 0, data: { recognition_text: '   ' } }) } },
        },
      },
      decodeAudio: async () => Buffer.alloc(64),
    },
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'empty');
});

/* ============================================================
   transcribeFeishuAudio: openai provider
   ============================================================ */

test('resolveOpenAiTranscriptionsUrl appends path only when needed', () => {
  assert.equal(
    resolveOpenAiTranscriptionsUrl('https://api.example.com/v1'),
    'https://api.example.com/v1/audio/transcriptions',
  );
  assert.equal(
    resolveOpenAiTranscriptionsUrl('https://api.example.com/v1/'),
    'https://api.example.com/v1/audio/transcriptions',
  );
  assert.equal(
    resolveOpenAiTranscriptionsUrl('https://api.example.com/v1/audio/transcriptions'),
    'https://api.example.com/v1/audio/transcriptions',
  );
  assert.equal(resolveOpenAiTranscriptionsUrl('  '), '');
});

test('transcribeFeishuAudio (openai) uploads raw ogg multipart and parses transcript (>60s allowed)', async () => {
  const audioBytes = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x01, 0x02]);
  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(url);
    capturedInit = init;
    return new Response(JSON.stringify({ text: ' 外部识别结果 ' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;

  const result = await transcribeFeishuAudio(
    { audioBytes, durationMs: 120_000, fileName: 'voice.ogg' },
    {
      provider: 'openai',
      asrApiUrl: 'https://api.example.com/v1',
      asrApiKey: 'sk-test-key',
      fetchImpl,
    },
  );

  assert.deepEqual(result, {
    ok: true,
    text: '外部识别结果',
    provider: 'openai',
    durationMs: 120_000,
  });
  assert.equal(capturedUrl, 'https://api.example.com/v1/audio/transcriptions');
  assert.equal(capturedInit?.method, 'POST');
  const headers = capturedInit?.headers as Record<string, string>;
  assert.equal(headers.Authorization, 'Bearer sk-test-key');
  assert.ok(capturedInit?.signal instanceof AbortSignal);

  assert.ok(capturedInit?.body instanceof FormData);
  const form = capturedInit.body;
  assert.equal(form.get('model'), 'whisper-1');
  const uploaded = form.get('file');
  assert.ok(uploaded instanceof Blob);
  const file = uploaded as File;
  assert.equal(file.name, 'voice.ogg');
  assert.equal(file.type, 'audio/ogg');
  const uploadedBytes = new Uint8Array(await file.arrayBuffer());
  assert.deepEqual(Array.from(uploadedBytes), Array.from(audioBytes));
});

test('transcribeFeishuAudio (openai) honors full endpoint and custom model', async () => {
  let capturedUrl = '';
  let capturedModel = '';
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(url);
    const form = init?.body as FormData;
    capturedModel = String(form.get('model'));
    return new Response(JSON.stringify({ text: 'ok' }), { status: 200 });
  }) as unknown as typeof fetch;

  const result = await transcribeFeishuAudio(
    { audioBytes: new Uint8Array([1, 2, 3]) },
    {
      provider: 'openai',
      asrApiUrl: 'https://asr.example.com/v1/audio/transcriptions',
      asrModel: 'whisper-large-v3',
      fetchImpl,
    },
  );
  assert.equal(result.ok, true);
  assert.equal(capturedUrl, 'https://asr.example.com/v1/audio/transcriptions');
  assert.equal(capturedModel, 'whisper-large-v3');
});

test('transcribeFeishuAudio (openai) maps HTTP errors to asr_failed', async () => {
  const fetchImpl = (async () =>
    new Response(JSON.stringify({ error: { message: 'invalid api key' } }), {
      status: 401,
      statusText: 'Unauthorized',
    })) as unknown as typeof fetch;

  const result = await transcribeFeishuAudio(
    { audioBytes: new Uint8Array([1, 2, 3]), durationMs: 1000 },
    {
      provider: 'openai',
      asrApiUrl: 'https://api.example.com/v1',
      asrApiKey: 'bad-key',
      fetchImpl,
    },
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'asr_failed');
  assert.match(result.userMessage, /HTTP 401/);
  assert.match(result.detail ?? '', /invalid api key/);
});

test('transcribeFeishuAudio (openai) requires asrApiUrl and reports timeout', async () => {
  const missing = await transcribeFeishuAudio(
    { audioBytes: new Uint8Array([1, 2, 3]) },
    { provider: 'openai' },
  );
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, 'asr_failed');

  const timeoutImpl = (async () => {
    const err = new Error('The operation was aborted due to timeout');
    err.name = 'TimeoutError';
    throw err;
  }) as unknown as typeof fetch;
  const timedOut = await transcribeFeishuAudio(
    { audioBytes: new Uint8Array([1, 2, 3]) },
    {
      provider: 'openai',
      asrApiUrl: 'https://api.example.com/v1',
      timeoutMs: 1000,
      fetchImpl: timeoutImpl,
    },
  );
  assert.equal(timedOut.ok, false);
  if (timedOut.ok) return;
  assert.equal(timedOut.code, 'asr_failed');
  assert.match(timedOut.userMessage, /超时/);
});

test('transcribeFeishuAudio (openai) returns empty for blank text response', async () => {
  const fetchImpl = (async () =>
    new Response(JSON.stringify({ text: '' }), { status: 200 })) as unknown as typeof fetch;
  const result = await transcribeFeishuAudio(
    { audioBytes: new Uint8Array([1, 2, 3]) },
    {
      provider: 'openai',
      asrApiUrl: 'https://api.example.com/v1',
      fetchImpl,
    },
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'empty');
});
