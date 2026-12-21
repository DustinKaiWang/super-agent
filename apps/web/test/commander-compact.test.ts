import { strict as assert } from 'node:assert';
import { afterEach, describe, it } from 'node:test';
import type { Session } from '@super-agent/protocol';
import { api } from '../src/api.ts';
import { setLang } from '../src/i18n/index.ts';
import {
  COMMANDER_COMPACT_LEVELS,
  commanderCompactDescription,
  commanderCompactFollowGlobalLabel,
  commanderCompactLabel,
  commanderCompactLevelFromSelect,
  commanderCompactOptionMetas,
  commanderCompactSelectOptions,
  commanderCompactSelectValue,
  commanderCompactTriggerLabel,
  resolveEffectiveCommanderCompactLevel,
  supportsCommanderCompactOverride,
} from '../src/lib/commander-compact.ts';

function restoreLang() {
  setLang('en');
}

afterEach(() => {
  restoreLang();
});

describe('commander-compact labels & descriptions', () => {
  it('keeps the canonical tier order', () => {
    assert.deepEqual([...COMMANDER_COMPACT_LEVELS], ['standard', 'large', 'max']);
  });

  it('renders Chinese labels and descriptions', () => {
    setLang('zh');
    assert.equal(commanderCompactLabel('standard'), '标准 120K');
    assert.equal(commanderCompactLabel('large'), '加大 256K');
    assert.equal(commanderCompactLabel('max'), '最大');
    assert.equal(commanderCompactDescription('standard'), '省 Token、高频压缩');
    assert.equal(commanderCompactDescription('large'), '默认推荐');
    assert.equal(commanderCompactDescription('max'), '跟随模型上限 × 85%');
    assert.deepEqual(
      commanderCompactOptionMetas().map((meta) => [meta.level, meta.label, meta.description]),
      [
        ['standard', '标准 120K', '省 Token、高频压缩'],
        ['large', '加大 256K', '默认推荐'],
        ['max', '最大', '跟随模型上限 × 85%'],
      ],
    );
  });

  it('renders English labels and descriptions', () => {
    setLang('en');
    assert.equal(commanderCompactLabel('standard'), 'Standard 120K');
    assert.equal(commanderCompactLabel('large'), 'Large 256K');
    assert.equal(commanderCompactLabel('max'), 'Max');
    assert.equal(commanderCompactDescription('standard'), 'Saves tokens, compacts more often');
    assert.equal(commanderCompactDescription('large'), 'Recommended default');
    assert.equal(commanderCompactDescription('max'), 'Follow model limit × 85%');
  });
});

describe('resolveEffectiveCommanderCompactLevel', () => {
  it('prefers the per-session override', () => {
    assert.equal(resolveEffectiveCommanderCompactLevel('standard', 'max'), 'standard');
    assert.equal(resolveEffectiveCommanderCompactLevel('max', 'standard'), 'max');
  });

  it('falls back to the global default when the session follows global', () => {
    assert.equal(resolveEffectiveCommanderCompactLevel(null, 'max'), 'max');
    assert.equal(resolveEffectiveCommanderCompactLevel(undefined, 'standard'), 'standard');
  });

  it('falls back to the protocol default when neither level is known', () => {
    assert.equal(resolveEffectiveCommanderCompactLevel(null, null), 'large');
    assert.equal(resolveEffectiveCommanderCompactLevel(undefined, undefined), 'large');
  });
});

describe('commander-compact select helpers', () => {
  it('maps null/undefined session levels to the follow-global sentinel', () => {
    assert.equal(commanderCompactSelectValue(null), 'global');
    assert.equal(commanderCompactSelectValue(undefined), 'global');
    assert.equal(commanderCompactSelectValue('standard'), 'standard');
    assert.equal(commanderCompactSelectValue('large'), 'large');
    assert.equal(commanderCompactSelectValue('max'), 'max');
  });

  it('maps the follow-global sentinel back to null', () => {
    assert.equal(commanderCompactLevelFromSelect('global'), null);
    assert.equal(commanderCompactLevelFromSelect('standard'), 'standard');
    assert.equal(commanderCompactLevelFromSelect('large'), 'large');
    assert.equal(commanderCompactLevelFromSelect('max'), 'max');
  });

  it('formats the follow-global label with the current effective tier', () => {
    setLang('zh');
    assert.equal(commanderCompactFollowGlobalLabel('large'), '跟随全局（当前为 加大 256K）');
    assert.equal(commanderCompactFollowGlobalLabel('standard'), '跟随全局（当前为 标准 120K）');
    assert.equal(commanderCompactFollowGlobalLabel(null), '跟随全局（当前为 加大 256K）');
    setLang('en');
    assert.equal(commanderCompactFollowGlobalLabel('max'), 'Follow global (currently Max)');
  });

  it('formats the topbar trigger label', () => {
    setLang('zh');
    assert.equal(commanderCompactTriggerLabel(null), '跟随全局');
    assert.equal(commanderCompactTriggerLabel('standard'), '标准 120K');
    assert.equal(commanderCompactTriggerLabel('max'), '最大');
    setLang('en');
    assert.equal(commanderCompactTriggerLabel(undefined), 'Follow global');
    assert.equal(commanderCompactTriggerLabel('large'), 'Large 256K');
  });

  it('builds four dropdown options with global first and effective global tier', () => {
    setLang('zh');
    const options = commanderCompactSelectOptions('max');
    assert.deepEqual(options.map((o) => o.value), ['global', 'standard', 'large', 'max']);
    assert.equal(options[0].label, '跟随全局（当前为 最大）');
    assert.equal(options[0].hint, '使用设置页的全局阈值');
    assert.deepEqual(options.slice(1).map((o) => o.label), ['标准 120K', '加大 256K', '最大']);
    assert.deepEqual(
      options.slice(1).map((o) => o.hint),
      ['省 Token、高频压缩', '默认推荐', '跟随模型上限 × 85%'],
    );
  });
});

describe('supportsCommanderCompactOverride', () => {
  it('allows only Commander sessions', () => {
    assert.equal(supportsCommanderCompactOverride('commander'), true);
    assert.equal(supportsCommanderCompactOverride('operator'), false);
    assert.equal(supportsCommanderCompactOverride(''), false);
    assert.equal(supportsCommanderCompactOverride(null), false);
    assert.equal(supportsCommanderCompactOverride(undefined), false);
  });
});

describe('commander-compact API contract', () => {
  const originalFetch = globalThis.fetch;

  function mockJsonFetch(body: unknown, status = 200) {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, init });
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    return calls;
  }

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('GETs and PUTs the global Commander compact setting', async () => {
    const getCalls = mockJsonFetch({ defaultLevel: 'max' });
    assert.deepEqual(await api.getCommanderCompactSettings(), { defaultLevel: 'max' });
    assert.equal(getCalls[0].url, '/api/settings/commander-compact');
    assert.equal(getCalls[0].init?.method, undefined);

    const putCalls = mockJsonFetch({ defaultLevel: 'standard' });
    assert.deepEqual(await api.updateCommanderCompactSettings('standard'), { defaultLevel: 'standard' });
    assert.equal(putCalls[0].url, '/api/settings/commander-compact');
    assert.equal(putCalls[0].init?.method, 'PUT');
    assert.equal(putCalls[0].init?.body, JSON.stringify({ defaultLevel: 'standard' }));
  });

  it('PATCHes a session override and accepts a raw Session response', async () => {
    const rawSession = { id: 's-1', role: 'commander', contextCompactLevel: 'standard' } as unknown as Session;
    const calls = mockJsonFetch(rawSession);
    const updated = await api.patchSession('s-1', { contextCompactLevel: 'standard' });
    assert.deepEqual(updated, rawSession);
    assert.equal(calls[0].url, '/api/sessions/s-1');
    assert.equal(calls[0].init?.method, 'PATCH');
    assert.equal(calls[0].init?.body, JSON.stringify({ contextCompactLevel: 'standard' }));
  });

  it('PATCHes a follow-global reset (null) and unwraps a legacy envelope', async () => {
    const rawSession = { id: 's-2', role: 'commander', contextCompactLevel: null } as unknown as Session;
    const calls = mockJsonFetch({ session: rawSession });
    const updated = await api.patchSession('s-2', { contextCompactLevel: null });
    assert.deepEqual(updated, rawSession);
    assert.equal(calls[0].init?.body, JSON.stringify({ contextCompactLevel: null }));
  });
});
