import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  NodeInfo,
  WslEnvStatus,
  WslManagedContainer,
} from '@super-agent/protocol';

// Components import CSS files for Vite; stub `.css` so Node can load them.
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
const {
  WslContainerModal,
  WslMountsModal,
  filterMountableProjects,
  formatWslMountedProjectsSummary,
  getDefaultUsableDistro,
  getWslDistroReason,
  isUsableWslDistro,
  parseOptionalPort,
} = await import('../src/components/WslContainerModal.tsx');
const {
  NodesView,
  getWslContainerStatusView,
  getWslMenuItems,
  getWslSurfaceAction,
  shortContainerId,
} = await import('../src/components/NodesView.tsx');
const {
  buildCredentialRouteOptions,
  isCommanderEligibleNode,
} = await import('../src/lib/operator-pool.ts');
const { buildSwitcherItems } = await import('../src/components/CommanderEngineSwitcher.tsx');

const baseEnv: WslEnvStatus = {
  supported: true,
  platform: 'win32',
  wslAvailable: true,
  distros: [
    {
      name: 'Ubuntu-24.04',
      state: 'Running',
      version: 2,
      isDefault: true,
      dockerAvailable: true,
      dockerVersion: '27.3.1',
    },
    {
      name: 'Debian',
      state: 'Stopped',
      version: 1,
      isDefault: false,
      dockerAvailable: false,
    },
    {
      name: 'Alpine',
      state: 'Stopped',
      version: 2,
      isDefault: false,
      dockerAvailable: false,
      dockerError: 'docker command not found',
    },
  ],
  defaultDistro: 'Ubuntu-24.04',
  linuxNodeAppReady: false,
  linuxNodeAppDir: null,
  canAutoBuildLinuxNodeApp: true,
};

const baseNode: NodeInfo = {
  id: 'wsl-node-1',
  name: 'WSL Claude 容器',
  kind: 'remote',
  endpoint: 'http://127.0.0.1:28732',
  status: 'online',
  enabled: true,
  harnesses: ['pi', 'claude-code'],
  lastHeartbeatAt: '2026-12-28T07:00:00.000Z',
  specs: {
    os: 'Linux',
    arch: 'x64',
    runtime: 'docker',
    cpuLabel: '8 vCPU',
    ramTotalGb: 16,
    diskTotalGb: 100,
  },
  metrics: {
    cpuPct: 12,
    ramUsedGb: 2.5,
    ramFreeGb: 13.5,
    diskFreeGb: 80,
    activeOperators: 0,
  },
};

const baseContainer: WslManagedContainer = {
  nodeId: 'wsl-node-1',
  name: 'WSL Claude 容器',
  wslDistro: 'Ubuntu-24.04',
  containerName: 'sa-wsl-node-1',
  containerId: 'abcdef1234567890',
  liveContainerId: 'abcdef1234567890',
  imageTag: 'super-agent-node:wsl',
  clis: ['claude-code'],
  mountedProjectIds: [],
  port: 28732,
  endpoint: 'http://127.0.0.1:28732',
  runtimeState: 'running',
  sameInstance: true,
  recreateCount: 2,
  loginCommands: [
    {
      cli: 'claude-code',
      command: 'wsl -d Ubuntu-24.04 -- docker exec -it sa-wsl-node-1 claude',
    },
  ],
  createdAt: '2026-12-28T06:00:00.000Z',
  updatedAt: '2026-12-28T07:00:00.000Z',
  lastRecreatedAt: '2026-12-28T06:30:00.000Z',
};

test('distro helpers filter WSL2 + Docker distros and explain reasons', () => {
  setLang('zh');
  assert.equal(isUsableWslDistro(baseEnv.distros[0]!), true);
  assert.equal(isUsableWslDistro(baseEnv.distros[1]!), false);
  assert.equal(isUsableWslDistro(baseEnv.distros[2]!), false);
  assert.equal(getDefaultUsableDistro(baseEnv), 'Ubuntu-24.04');
  assert.equal(getWslDistroReason(baseEnv.distros[0]!), 'Docker 27.3.1');
  assert.ok(getWslDistroReason(baseEnv.distros[1]!).includes('WSL1'));
  assert.equal(getWslDistroReason(baseEnv.distros[2]!), 'docker command not found');
});

test('parseOptionalPort validates empty and range boundaries', () => {
  setLang('zh');
  assert.deepEqual(parseOptionalPort(''), { error: null });
  assert.deepEqual(parseOptionalPort('   '), { error: null });
  assert.deepEqual(parseOptionalPort('28732'), { port: 28732, error: null });
  assert.ok(parseOptionalPort('80').error);
  assert.ok(parseOptionalPort('70000').error);
  assert.ok(parseOptionalPort('abc').error);
});

test('status view and shortContainerId format container metadata', () => {
  setLang('zh');
  assert.equal(shortContainerId(baseContainer), 'abcdef123456');
  assert.equal(getWslContainerStatusView(baseContainer).label, '容器运行中');
  assert.equal(
    getWslContainerStatusView({ ...baseContainer, runtimeState: 'stopped' }).label,
    '容器已停止',
  );
  assert.equal(
    getWslContainerStatusView({ ...baseContainer, runtimeState: 'missing' }).label,
    '容器已丢失',
  );
  assert.equal(
    getWslContainerStatusView({ ...baseContainer, runtimeState: 'unknown' }).label,
    '状态未知',
  );
});

test('WslContainerModal renders env hints, disabled non-docker distros, and CLI cards', () => {
  setLang('zh');
  const html = renderToStaticMarkup(
    React.createElement(WslContainerModal, {
      open: true,
      env: baseEnv,
      onClose: () => {},
      onCreated: () => {},
      onToast: () => {},
    }),
  );
  assert.ok(html.includes('零宿主机持久卷'));
  assert.ok(html.includes('首次创建将自动准备 Linux Node 运行时'));
  assert.ok(html.includes('不勾选则仅运行内置 Pi SDK，镜像最轻'));
  assert.ok(html.includes('Ubuntu-24.04'));
  assert.ok(html.includes('Docker 27.3.1'));
  assert.ok(html.includes('disabled=""'));
  assert.ok(html.includes('Claude Code'));
  assert.ok(html.includes('Codex'));
  assert.ok(html.includes('Grok Build'));
});

test('NodesView hides WSL button when unsupported and shows lifecycle controls when managed', () => {
  setLang('zh');
  const hiddenHtml = renderToStaticMarkup(
    React.createElement(NodesView, {
      nodes: [baseNode],
      harnesses: [],
      onUpdateNode: () => {},
      onAddRemoteNode: async () => {},
      onDeleteNode: async () => {},
      onToast: () => {},
      onClose: () => {},
      initialWslEnv: { ...baseEnv, supported: false },
      initialWslContainers: [],
    }),
  );
  assert.ok(!hiddenHtml.includes('+ 新建 WSL 容器节点'));

  const managedHtml = renderToStaticMarkup(
    React.createElement(NodesView, {
      nodes: [baseNode],
      harnesses: [],
      onUpdateNode: () => {},
      onAddRemoteNode: async () => {},
      onDeleteNode: async () => {},
      onToast: () => {},
      onClose: () => {},
      initialWslEnv: baseEnv,
      initialWslContainers: [
        { ...baseContainer, sameInstance: false, runtimeState: 'missing' },
      ],
    }),
  );
  assert.ok(managedHtml.includes('+ 新建 WSL 容器节点'));
  assert.ok(managedHtml.includes('容器已丢失'));
  assert.ok(managedHtml.includes('WSL2 · Ubuntu-24.04'));
  assert.ok(managedHtml.includes('abcdef123456'));
  assert.ok(managedHtml.includes('已重建 2 次'));
  assert.ok(managedHtml.includes('容器实例已变更或丢失'));
  assert.ok(managedHtml.includes('aria-haspopup="menu"'));
  assert.ok(managedHtml.includes('aria-expanded="false"'));
  assert.ok(managedHtml.includes('aria-label="更多容器操作"'));
  // Duplicate naked header remove button must be removed for WSL managed containers.
  assert.ok(!managedHtml.includes('btn-ghost-danger'));
  assert.ok(managedHtml.includes('aria-label="复制 Claude Code 登录命令"'));
  assert.ok(managedHtml.includes('终端登录'));
  assert.ok(managedHtml.includes('Claude Code'));
});

test('WSL container surface keeps only one low-risk action and tucks risky actions into menu', () => {
  setLang('zh');
  const runningContainer: WslManagedContainer = { ...baseContainer, runtimeState: 'running' };
  const stoppedContainer: WslManagedContainer = { ...baseContainer, runtimeState: 'stopped' };
  const missingContainer: WslManagedContainer = { ...baseContainer, runtimeState: 'missing' };

  assert.equal(getWslSurfaceAction(runningContainer), 'restart');
  assert.deepEqual(getWslMenuItems(runningContainer), ['stop', 'recreate', 'delete']);
  assert.equal(getWslSurfaceAction(stoppedContainer), 'start');
  assert.deepEqual(getWslMenuItems(stoppedContainer), ['recreate', 'delete']);
  assert.equal(getWslSurfaceAction(missingContainer), null);
  assert.deepEqual(getWslMenuItems(missingContainer), ['recreate', 'delete']);

  const nodeWithWorkDir = { ...baseNode, workDir: '/srv/super-agent/work' } as NodeInfo;

  const runningHtml = renderToStaticMarkup(
    React.createElement(NodesView, {
      nodes: [nodeWithWorkDir],
      harnesses: [],
      onUpdateNode: () => {},
      onAddRemoteNode: async () => {},
      onDeleteNode: async () => {},
      onToast: () => {},
      onClose: () => {},
      initialWslEnv: baseEnv,
      initialWslContainers: [runningContainer],
    }),
  );
  assert.ok(runningHtml.includes('title="重启容器（保留登录态）"'));
  assert.ok(runningHtml.includes('>重启</button>'));
  assert.ok(!runningHtml.includes('重启（保留登录态）'));
  assert.ok(!runningHtml.includes('>停止</button>'));
  assert.ok(!runningHtml.includes('>重建</button>'));
  assert.ok(!runningHtml.includes('>移除</button>'));
  assert.ok(runningHtml.includes('class="node-meta-label">工作目录</span>'));
  assert.ok(runningHtml.includes('title="/srv/super-agent/work"'));
  assert.ok(runningHtml.includes('aria-label="复制工作目录"'));

  const stoppedHtml = renderToStaticMarkup(
    React.createElement(NodesView, {
      nodes: [baseNode],
      harnesses: [],
      onUpdateNode: () => {},
      onAddRemoteNode: async () => {},
      onDeleteNode: async () => {},
      onToast: () => {},
      onClose: () => {},
      initialWslEnv: baseEnv,
      initialWslContainers: [stoppedContainer],
    }),
  );
  assert.ok(stoppedHtml.includes('>启动</button>'));
  assert.ok(!stoppedHtml.includes('>重启</button>'));
  assert.ok(!stoppedHtml.includes('>停止</button>'));
  assert.ok(!stoppedHtml.includes('>重建</button>'));

  // Non-WSL remote node keeps its header remove button.
  const remoteHtml = renderToStaticMarkup(
    React.createElement(NodesView, {
      nodes: [{ ...baseNode, id: 'remote-plain' }],
      harnesses: [],
      onUpdateNode: () => {},
      onAddRemoteNode: async () => {},
      onDeleteNode: async () => {},
      onToast: () => {},
      onClose: () => {},
      initialWslEnv: baseEnv,
      initialWslContainers: [],
    }),
  );
  assert.ok(remoteHtml.includes('btn-ghost-danger'));
  assert.ok(remoteHtml.includes('>移除</button>'));
});

test('isCommanderEligibleNode allows local and local WSL containers, rejects plain remote', () => {
  assert.equal(isCommanderEligibleNode({ kind: 'local' }), true);
  assert.equal(isCommanderEligibleNode({ kind: 'remote', isLocalWsl: true }), true);
  assert.equal(isCommanderEligibleNode({ kind: 'remote', isLocalWsl: false }), false);
  assert.equal(isCommanderEligibleNode({ kind: 'remote' }), false);
  assert.equal(isCommanderEligibleNode(null), false);
  assert.equal(isCommanderEligibleNode(undefined), false);
});

test('Commander routes include WSL containers and gate availability by mounted projectId', () => {
  setLang('zh');
  const localNode: NodeInfo = {
    ...baseNode,
    id: 'local-host',
    name: 'Host',
    kind: 'local',
    endpoint: '',
  };
  const wslNode: NodeInfo = {
    ...baseNode,
    id: 'wsl-node-1',
    name: 'WSL Ubuntu',
    kind: 'remote',
    isLocalWsl: true,
    mountedProjectIds: ['proj-a'],
  };
  const remoteNode: NodeInfo = {
    ...baseNode,
    id: 'lan-node-1',
    name: 'LAN Box',
    kind: 'remote',
  };

  const harnesses = [
    {
      id: 'h-local',
      adapterId: 'pi',
      nodeId: 'local-host',
      name: 'Local Pi',
      enabled: true,
      availability: 'available',
      models: [{ id: 'm-1', name: 'Model 1', enabled: true }],
    },
    {
      id: 'h-wsl',
      adapterId: 'claude-code',
      nodeId: 'wsl-node-1',
      name: 'WSL Claude',
      enabled: true,
      availability: 'available',
      models: [{ id: 'm-2', name: 'Model 2', enabled: true }],
    },
    {
      id: 'h-lan',
      adapterId: 'codex',
      nodeId: 'lan-node-1',
      name: 'LAN Codex',
      enabled: true,
      availability: 'available',
      models: [{ id: 'm-3', name: 'Model 3', enabled: true }],
    },
  ];

  // Global pool: local + WSL included, plain LAN excluded.
  const globalOptions = buildCredentialRouteOptions(harnesses, [localNode, wslNode, remoteNode], [], {
    localOnly: true,
    excludeDisabledHarnesses: true,
  });
  assert.deepEqual(
    globalOptions.map((o) => o.harnessId),
    ['h-local', 'h-wsl'],
  );
  assert.equal(globalOptions.find((o) => o.harnessId === 'h-wsl')?.isLocalWsl, true);
  assert.equal(globalOptions.find((o) => o.harnessId === 'h-wsl')?.available, true);

  // Project A (mounted): WSL route is available.
  const itemsA = buildSwitcherItems({
    harnesses,
    nodes: [localNode, wslNode, remoteNode],
    projectId: 'proj-a',
    currentHarnessId: 'h-local',
    currentModelId: 'm-1',
  });
  const wslItemA = itemsA.find((i) => i.harnessId === 'h-wsl');
  assert.ok(wslItemA);
  assert.equal(wslItemA.available, true);

  // Project B (not mounted): WSL route stays visible as disabled with mount hint.
  const itemsB = buildSwitcherItems({
    harnesses,
    nodes: [localNode, wslNode, remoteNode],
    projectId: 'proj-b',
    currentHarnessId: 'h-local',
    currentModelId: 'm-1',
  });
  const wslItemB = itemsB.find((i) => i.harnessId === 'h-wsl');
  assert.ok(wslItemB);
  assert.equal(wslItemB.available, false);
  assert.equal(wslItemB.unavailableReason, '需先在执行节点中挂载当前项目');
});

test('WSL mounted projects summary and modals render mounted and empty states cleanly', () => {
  setLang('zh');
  const projects = [
    { id: '__global__', name: 'Pelican', repoPath: '' },
    { id: 'proj-a', name: 'Super Agent', repoPath: 'D:/work/super-agent' },
    { id: 'proj-b', name: 'Alpha App', repoPath: 'D:/work/alpha' },
  ];

  assert.deepEqual(
    filterMountableProjects(projects).map((p) => p.id),
    ['proj-a', 'proj-b'],
  );

  const emptySummary = formatWslMountedProjectsSummary([], projects);
  assert.equal(emptySummary.isEmpty, true);
  assert.equal(emptySummary.summaryText, '未挂载（暂不可用）');

  const populatedSummary = formatWslMountedProjectsSummary(['proj-a', 'proj-b'], projects);
  assert.equal(populatedSummary.isEmpty, false);
  assert.equal(populatedSummary.summaryText, '2 个项目 · Super Agent、Alpha App');
  assert.ok(populatedSummary.titleText.includes('D:/work/super-agent'));

  const modalHtml = renderToStaticMarkup(
    React.createElement(WslContainerModal, {
      open: true,
      env: baseEnv,
      projects,
      onClose: () => {},
      onCreated: () => {},
      onToast: () => {},
    }),
  );
  assert.ok(modalHtml.includes('挂载项目（只读，可多选）'));
  assert.ok(modalHtml.includes('Super Agent'));
  assert.ok(modalHtml.includes('D:/work/super-agent'));
  assert.ok(!modalHtml.includes('Pelican'));
  assert.ok(modalHtml.includes('仅已挂载的项目可使用该容器的 Harness'));

  const mountsModalHtml = renderToStaticMarkup(
    React.createElement(WslMountsModal, {
      open: true,
      container: { ...baseContainer, mountedProjectIds: ['proj-a'] },
      projects,
      onClose: () => {},
      onSaved: () => {},
      onToast: () => {},
    }),
  );
  assert.ok(mountsModalHtml.includes('管理挂载项目'));
  assert.ok(mountsModalHtml.includes('保存后将自动重建容器约 2–3 秒，订阅登录态保留'));

  const nodeCardMountedHtml = renderToStaticMarkup(
    React.createElement(NodesView, {
      nodes: [baseNode],
      harnesses: [],
      projects,
      onUpdateNode: () => {},
      onAddRemoteNode: async () => {},
      onDeleteNode: async () => {},
      onToast: () => {},
      onClose: () => {},
      initialWslEnv: baseEnv,
      initialWslContainers: [{ ...baseContainer, mountedProjectIds: ['proj-a', 'proj-b'] }],
    }),
  );
  assert.ok(nodeCardMountedHtml.includes('挂载项目'));
  assert.ok(nodeCardMountedHtml.includes('2 个项目 · Super Agent、Alpha App'));

  const nodeCardEmptyHtml = renderToStaticMarkup(
    React.createElement(NodesView, {
      nodes: [baseNode],
      harnesses: [],
      projects,
      onUpdateNode: () => {},
      onAddRemoteNode: async () => {},
      onDeleteNode: async () => {},
      onToast: () => {},
      onClose: () => {},
      initialWslEnv: baseEnv,
      initialWslContainers: [{ ...baseContainer, mountedProjectIds: [] }],
    }),
  );
  assert.ok(nodeCardEmptyHtml.includes('未挂载（暂不可用）'));
});
