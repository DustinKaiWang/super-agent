import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CommanderHandoverTimelineMeta, SessionEvent } from '@super-agent/protocol';
import { ChatTimeline } from '../src/components/ChatTimeline.tsx';
import { setLang } from '../src/i18n/index.ts';

const CREATED_AT = '2026-01-01T00:00:00.000Z';

function handoverMeta(
  overrides: Partial<CommanderHandoverTimelineMeta> = {},
): CommanderHandoverTimelineMeta {
  return {
    kind: 'commander_handover',
    fromHarnessId: 'claude',
    toHarnessId: 'codex',
    fromHarnessName: 'Claude Code',
    toHarnessName: 'Codex CLI',
    reason: 'failover',
    briefMarkdown: '## Brief\n- keep going',
    degraded: false,
    usedFallback: false,
    elapsedMs: 2300,
    createdAt: CREATED_AT,
    ...overrides,
  };
}

function render(events: SessionEvent[]): string {
  setLang('zh');
  return renderToStaticMarkup(
    createElement(ChatTimeline, {
      events,
      streamingText: '',
      status: 'idle',
    }),
  );
}

describe('Commander handover timeline', () => {
  it('renders a collapsed handover divider with failover copy and degraded badge', () => {
    const meta = handoverMeta({ degraded: true, usedFallback: true });
    const divider: SessionEvent = {
      id: 'divider-1',
      sessionId: 'session-1',
      seq: 1,
      type: 'divider',
      payload: {},
      usage: null,
      createdAt: CREATED_AT,
      dividerKind: 'commander_handover',
      dividerText: 'legacy divider copy',
      commanderHandover: meta,
    };

    const html = render([divider]);

    assert.match(html, /timeline-divider-commander_handover/);
    assert.match(html, /主引擎异常，已自动交接至 Codex CLI/);
    assert.match(html, /已降级为骨架交接/);
    assert.match(html, /aria-expanded="false"/);
    assert.doesNotMatch(html, /timeline-handover-detail/);
    assert.doesNotMatch(html, /legacy divider copy/);
  });

  it('uses the manual-switch summary and accepts payload-only handover meta', () => {
    const divider: SessionEvent = {
      id: 'divider-2',
      sessionId: 'session-1',
      seq: 2,
      type: 'divider',
      payload: {
        kind: 'commander_handover',
        fromHarnessId: 'claude',
        toHarnessId: 'deepseek',
        fromHarnessName: 'Claude Code',
        toHarnessName: 'DeepSeek Harness',
        reason: 'manual_switch',
        elapsedMs: 800,
      },
      usage: null,
      createdAt: CREATED_AT,
    };

    const html = render([divider]);

    assert.match(html, /已交接至 DeepSeek Harness/);
    assert.doesNotMatch(html, /已降级为骨架交接/);
  });

  it('marks an interrupted assistant bubble while keeping partial content', () => {
    const partial: SessionEvent = {
      id: 'assistant-1',
      sessionId: 'session-1',
      seq: 3,
      type: 'assistant_msg',
      payload: { text: 'partial answer before interruption', interrupted: true },
      usage: null,
      createdAt: CREATED_AT,
      interrupted: true,
    };

    const html = render([partial]);

    assert.match(html, /partial answer before interruption/);
    assert.match(html, /assistant-interrupted/);
    assert.match(html, /已中断/);
  });
});
