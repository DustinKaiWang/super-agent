import { strict as assert } from 'node:assert';
import { register } from 'node:module';
import { describe, it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CredentialPublic, HarnessEngine, NodeInfo } from '@super-agent/protocol';
import { enginePrereqHint } from '../src/lib/engine-prereq.ts';

// RoleEngineSelector imports its stylesheet for Vite; stub `.css` so Node can load the component.
register(
  'data:text/javascript,' +
    encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('.css')) {
    return { url: 'data:text/javascript,export default {}', shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`),
);

const { setLang } = await import('../src/i18n/index.ts');
const { RoleEngineSelector } = await import('../src/components/RoleEngineSelector.tsx');
const icons = await import('../src/components/icons.tsx');
setLang('zh');

const nodes: NodeInfo[] = [
  { id: 'node-local', name: '本地', kind: 'local', status: 'online', enabled: true } as NodeInfo,
];

const claudeEngine = {
  id: 'claude-code',
  name: 'Claude Code',
  description: '',
  defaultMode: 'sdk',
  supportedModes: ['sdk', 'cli'],
  defaultBaseUrl: 'https://api.anthropic.com',
  supports1m: true,
  cliBinaryHint: 'claude',
} as HarnessEngine;

const piEngine = {
  id: 'pi',
  name: 'Pi',
  description: '',
  defaultMode: 'sdk',
  supportedModes: ['sdk'],
  defaultBaseUrl: '',
  supports1m: false,
  cliBinaryHint: '',
} as HarnessEngine;

const anthropicCred = {
  id: 'cred-anthropic',
  name: 'Anthropic 官方',
  enabled: true,
  priority: 0,
  endpoints: [{ protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', enabled: true }],
  models: [{ id: 'claude-sonnet-4', name: 'Sonnet 4', protocols: ['anthropic'], enabled: true }],
} as unknown as CredentialPublic;

function renderSelector(adapterId: 'claude-code' | 'pi', mode: 'sdk' | 'cli'): string {
  return renderToStaticMarkup(
    createElement(RoleEngineSelector, {
      value: { adapterId, mode, nodeId: 'node-local' },
      engines: adapterId === 'pi' ? [piEngine] : [claudeEngine],
      nodes,
      credentials: [anthropicCred],
      onChange: () => {},
    }),
  );
}

describe('enginePrereqHint', () => {
  it('describes isolated credentials and the external CLI required for claude-code SDK', () => {
    const hint = enginePrereqHint('claude-code', 'sdk');
    assert.match(hint, /~\/\.claude/);
    assert.match(hint, /@anthropic-ai\/claude-code CLI/);
    assert.match(hint, /Linux 节点镜像已预装/);
  });

  it('describes isolated credentials and the external CLI required for codex SDK', () => {
    const hint = enginePrereqHint('codex', 'sdk');
    assert.match(hint, /~\/\.codex/);
    assert.match(hint, /@openai\/codex CLI/);
    assert.match(hint, /Linux 节点镜像已预装/);
  });

  it('states that pi SDK needs no external CLI and supports all three credential protocols', () => {
    const hint = enginePrereqHint('pi', 'sdk');
    assert.match(hint, /无需安装外部 CLI/);
    assert.match(hint, /Anthropic \/ OpenAI Chat \/ Responses/);
  });

  it('describes install, login, and API key guidance for grok-build in cli mode', () => {
    for (const mode of ['cli', 'sdk'] as const) {
      const hint = enginePrereqHint('grok-build', mode);
      assert.match(hint, /https:\/\/x\.ai\/cli\/install\.sh/);
      assert.match(hint, /https:\/\/x\.ai\/cli\/install\.ps1/);
      assert.match(hint, /@xai-official\/grok/);
      assert.match(hint, /grok login/);
      assert.match(hint, /API Key/);
    }
  });

  it('keeps the CLI-mode hint about reusing the local subscription login', () => {
    for (const adapterId of ['claude-code', 'codex', 'antigravity']) {
      assert.match(enginePrereqHint(adapterId, 'cli'), /复用本机 CLI 订阅登录态/);
    }
  });

  it('returns an empty hint for unknown adapters or blank ids', () => {
    assert.equal(enginePrereqHint('unknown', 'sdk'), '');
    assert.equal(enginePrereqHint('', 'sdk'), '');
    assert.equal(enginePrereqHint('  ', 'cli'), '');
  });
});

describe('RoleEngineSelector prerequisite rendering', () => {
  it('renders the claude-code SDK external CLI hint in the selector', () => {
    const html = renderSelector('claude-code', 'sdk');
    assert.match(html, /data-engine-prereq="claude-code"/);
    assert.match(html, /@anthropic-ai\/claude-code CLI/);
    assert.match(html, /~\/\.claude/);
  });

  it('renders the pi SDK no-external-CLI hint without a CLI mode toggle', () => {
    const html = renderSelector('pi', 'sdk');
    assert.match(html, /data-engine-prereq="pi"/);
    assert.match(html, /无需安装外部 CLI/);
    assert.match(html, /Anthropic \/ OpenAI Chat \/ Responses/);
    // Pi is SDK-only: only one mode button renders (no CLI toggle).
    assert.equal((html.match(/res-seg-btn/g) ?? []).length, 1);
  });

  it('renders both SDK and CLI mode toggles for claude-code', () => {
    const html = renderSelector('claude-code', 'sdk');
    assert.equal((html.match(/res-seg-btn/g) ?? []).length, 2);
  });
});

describe('Pi engine icon', () => {
  it('exports IconEnginePi and renders it for adapterId=pi', () => {
    assert.equal(typeof icons.IconEnginePi, 'function');
    const html = renderToStaticMarkup(
      createElement(icons.EngineIcon, { adapterId: 'pi', title: 'Pi' }),
    );
    assert.match(html, /<title>Pi<\/title>/);
    assert.match(html, /M3\.5 5\.25h9/);
    assert.doesNotMatch(html, /d="m4 4/); // not the generic CPU fallback
  });
});

describe('Grok Build engine icon', () => {
  it('exports IconEngineGrokBuild and renders it for adapterId=grok-build', () => {
    assert.equal(typeof icons.IconEngineGrokBuild, 'function');
    const html = renderToStaticMarkup(
      createElement(icons.EngineIcon, { adapterId: 'grok-build', title: 'Grok Build' }),
    );
    assert.match(html, /<title>Grok Build<\/title>/);
    assert.match(html, /M4 12 10\.5 4\.25/);
    assert.doesNotMatch(html, /d="m4 4/); // not the generic CPU fallback
  });
});
