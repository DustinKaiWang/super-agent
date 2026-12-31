import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  HarnessConfig,
  HarnessEngine,
  NodeInfo,
  WslEnvStatus,
  WslManagedContainer,
} from '@super-agent/protocol';
import { api } from '../api.ts';
import type { ProbeEngineCliResponse } from '../api.ts';
import { t, useLang } from '../i18n/index.ts';
import {
  formatWslMountedProjectsSummary,
  getWslCliLabel,
  WslContainerModal,
  WslMountsModal,
  type WslMountProjectOption,
} from './WslContainerModal.tsx';
import './nodes-cli-probe.css';
import '../styles/wsl-containers.css';

interface MiniMetric {
  label: string;
  value: string;
  pct: number;
}

type AutoSaveStatus = { kind: 'saving' | 'ok' | 'error'; message: string } | null;

function metricLevel(pct: number) {
  return pct >= 92 ? 'danger' : pct >= 80 ? 'warn' : 'normal';
}

function validateEndpointUrl(value: string): string | null {
  const raw = value.trim();
  if (!raw) return t('节点地址不能为空');
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return t('节点地址仅支持 http/https');
    }
  } catch {
    return t('节点地址格式无效');
  }
  return null;
}

/** CLI-capable adapter row shown in the node card's CLI strip. */
export interface CliProbeAdapter {
  adapterId: string;
  label: string;
}

type CliProbeState = { loading: boolean; res: ProbeEngineCliResponse | null; err: string | null };

const EMPTY_CLI_PROBE_STATES: Record<string, CliProbeState> = {};

const DEFAULT_CLI_PROBE_ADAPTERS: readonly CliProbeAdapter[] = [
  { adapterId: 'antigravity', label: 'Antigravity' },
  { adapterId: 'claude-code', label: 'Claude Code' },
  { adapterId: 'codex', label: 'Codex' },
  { adapterId: 'grok-build', label: 'Grok Build' },
];

/**
 * Adapters worth probing on a node: engines that declare CLI mode
 * (supportedModes includes cli, or a non-empty cliBinaryHint).
 * Falls back to the built-in CLI adapters when the engine catalog is missing.
 */
export function cliProbeAdapters(engines?: readonly HarnessEngine[]): readonly CliProbeAdapter[] {
  if (!engines || engines.length === 0) return DEFAULT_CLI_PROBE_ADAPTERS;
  const out: CliProbeAdapter[] = [];
  for (const engine of engines) {
    const supportsCli = engine.supportedModes
      ? engine.supportedModes.includes('cli')
      : String(engine.cliBinaryHint ?? '').trim().length > 0;
    if (!supportsCli) continue;
    out.push({ adapterId: engine.id, label: engine.name || engine.id });
  }
  return out.length > 0 ? out : DEFAULT_CLI_PROBE_ADAPTERS;
}

function cliProbeView(state: CliProbeState | undefined): {
  kind: 'unprobed' | 'loading' | 'ok' | 'missing' | 'error';
  meta: string;
  title: string;
} {
  if (!state) return { kind: 'unprobed', meta: t('未探测'), title: t('未探测') };
  if (state.loading) return { kind: 'loading', meta: t('探测中…'), title: t('探测中…') };
  if (state.err) return { kind: 'error', meta: t('探测失败'), title: state.err };
  const res = state.res;
  if (!res) return { kind: 'error', meta: t('探测失败'), title: t('探测失败') };
  const details = [res.cliPath, res.version ? 'v' + res.version : '', res.error ?? '']
    .filter(Boolean)
    .join(' · ');
  if (res.ok) {
    const version = res.version ? 'v' + res.version : t('可用');
    return {
      kind: 'ok',
      meta: version + ' · ' + t('{n} 模型', { n: res.models.length }),
      title: details || t('可用'),
    };
  }
  // available === false means the binary is absent; an error means the probe itself failed.
  return {
    kind: res.available ? 'error' : 'missing',
    meta: res.available ? t('探测失败') : t('未安装'),
    title: res.error || details || t('未安装'),
  };
}

interface CliProbeStripProps {
  adapters: readonly CliProbeAdapter[];
  offline: boolean;
  states: Record<string, CliProbeState>;
  onProbe: (adapterIds: string[]) => void;
}

function CliProbeStrip({ adapters, offline, states, onProbe }: CliProbeStripProps) {
  const busy = adapters.some((adapter) => states[adapter.adapterId]?.loading);
  return (
    <div className="ncp-root">
      <div className="ncp-head">
        <span className="ncp-title">{t('CLI 环境')}</span>
        <button
          type="button"
          className="ncp-btn"
          disabled={offline || busy}
          title={offline ? t('节点离线，无法探测 CLI') : t('探测该节点上可用的本地 CLI 引擎')}
          onClick={() => onProbe(adapters.map((adapter) => adapter.adapterId))}
        >
          {busy ? t('探测中…') : t('探测 CLI')}
        </button>
      </div>
      <div className="ncp-list">
        {adapters.map((adapter) => {
          const state = states[adapter.adapterId];
          const view = cliProbeView(state);
          return (
            <button
              key={adapter.adapterId}
              type="button"
              className="ncp-row"
              disabled={offline || state?.loading}
              title={view.title}
              onClick={() => onProbe([adapter.adapterId])}
            >
              <span className="ncp-row-name">
                <span className="ncp-dot" data-state={view.kind} />
                <span className="ncp-name">{adapter.label}</span>
              </span>
              <span className="ncp-meta" data-state={view.kind}>
                {view.meta}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function CopyIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M10.5 5.5V3.5a1.5 1.5 0 0 0-1.5-1.5H3.5A1.5 1.5 0 0 0 2 3.5V9a1.5 1.5 0 0 0 1.5 1.5h2" />
    </svg>
  );
}

function MoreDotsIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
    >
      <circle cx="3" cy="8" r="1.45" />
      <circle cx="8" cy="8" r="1.45" />
      <circle cx="13" cy="8" r="1.45" />
    </svg>
  );
}

export function getWslSurfaceAction(container: WslManagedContainer): 'restart' | 'start' | null {
  if (container.runtimeState === 'running') return 'restart';
  if (container.runtimeState === 'stopped') return 'start';
  return null;
}

export function getWslMenuItems(container: WslManagedContainer): Array<'stop' | 'recreate' | 'delete'> {
  const items: Array<'stop' | 'recreate' | 'delete'> = [];
  if (container.runtimeState === 'running') items.push('stop');
  items.push('recreate', 'delete');
  return items;
}

export function shortContainerId(container: WslManagedContainer): string {
  const raw = (container.liveContainerId || container.containerId || '').trim();
  if (!raw) return '—';
  return raw.slice(0, 12);
}

export function getWslContainerStatusView(container: WslManagedContainer): {
  label: string;
  badgeClass: string;
} {
  switch (container.runtimeState) {
    case 'running':
      return { label: t('容器运行中'), badgeClass: 'done' };
    case 'stopped':
      return { label: t('容器已停止'), badgeClass: 'neutral' };
    case 'missing':
      return { label: t('容器已丢失'), badgeClass: 'danger' };
    default:
      return { label: t('状态未知'), badgeClass: 'warn' };
  }
}

// Module-level cache so remounting NodesView (e.g. switching settings tabs)
// renders the WSL button/status immediately while a silent refresh runs.
let cachedWslEnv: WslEnvStatus | null = null;
let cachedWslContainers: WslManagedContainer[] | null = null;

function updateCachedWslEnv(env: WslEnvStatus): void {
  cachedWslEnv = env;
}

function updateCachedWslContainers(containers: WslManagedContainer[]): void {
  cachedWslContainers = containers;
}

interface NodesViewProps {
  nodes: NodeInfo[];
  harnesses: HarnessConfig[];
  onUpdateNode: (
    nodeId: string,
    patch: {
      name?: string;
      endpoint?: string;
      token?: string;
      enabled?: boolean;
    },
  ) => Promise<void> | void;
  onAddRemoteNode: (body: {
    endpoint: string;
    token?: string;
    name?: string;
  }) => Promise<void>;
  onDeleteNode: (nodeId: string) => Promise<void>;
  onToast: (msg: string) => void;
  onClose: () => void;
  /** Engine catalog used to derive which CLIs can be probed on a node. */
  engines?: readonly HarnessEngine[];
  /** Known projects used to configure read-only bind mounts for WSL containers. */
  projects?: readonly WslMountProjectOption[];
  /** Render inside the settings page: hide the standalone topbar/full-page wrapper. */
  embedded?: boolean;
  /** Optional preloaded WSL state (used by unit tests). */
  initialWslEnv?: WslEnvStatus | null;
  initialWslContainers?: WslManagedContainer[];
}

export function NodesView({
  nodes,
  harnesses,
  engines,
  projects,
  onUpdateNode,
  onAddRemoteNode,
  onDeleteNode,
  onToast,
  onClose,
  embedded = false,
  initialWslEnv,
  initialWslContainers,
}: NodesViewProps) {
  useLang();
  const [modalOpen, setModalOpen] = useState(false);
  const [wslModalOpen, setWslModalOpen] = useState(false);
  const [mountModalNodeId, setMountModalNodeId] = useState<string | null>(null);
  const [wslEnv, setWslEnv] = useState<WslEnvStatus | null>(
    initialWslEnv !== undefined ? initialWslEnv : cachedWslEnv,
  );
  const [wslContainers, setWslContainers] = useState<WslManagedContainer[]>(
    initialWslContainers !== undefined
      ? initialWslContainers
      : (cachedWslContainers ?? []),
  );
  const [wslBusy, setWslBusy] = useState<Record<string, 'start' | 'stop' | 'restart' | 'recreate' | 'delete'>>({});
  const [openMenuNodeId, setOpenMenuNodeId] = useState<string | null>(null);
  const openMenuRef = useRef<HTMLDivElement | null>(null);
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
  const [endpoint, setEndpoint] = useState('');
  const [customName, setCustomName] = useState('');
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [probePreview, setProbePreview] = useState<{
    ok: boolean;
    summary: string;
    harnesses?: string[];
  } | null>(null);
  const [autoSaving, setAutoSaving] = useState(false);
  const [autoSaveStatus, setAutoSaveStatus] = useState<AutoSaveStatus>(null);
  const [endpointError, setEndpointError] = useState<string | null>(null);
  const autoSavingRef = useRef(false);
  const [cliProbes, setCliProbes] = useState<Record<string, Record<string, CliProbeState>>>({});
  const cliAdapters = cliProbeAdapters(engines);

  useEffect(() => {
    if (!openMenuNodeId) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (openMenuRef.current && target && openMenuRef.current.contains(target)) {
        return;
      }
      setOpenMenuNodeId(null);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpenMenuNodeId(null);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [openMenuNodeId]);

  const wslContainerByNodeId = useMemo(() => {
    const map = new Map<string, WslManagedContainer>();
    for (const c of wslContainers) map.set(c.nodeId, c);
    return map;
  }, [wslContainers]);

  const refreshWslContainers = async () => {
    try {
      const res = await api.listWslContainers();
      updateCachedWslContainers(res.containers);
      setWslContainers(res.containers);
    } catch {
      // Silent failure: keep nodes view usable even if WSL API is unavailable.
    }
  };

  useEffect(() => {
    let active = true;
    void api
      .getWslContainerEnv()
      .then((res) => {
        updateCachedWslEnv(res.env);
        if (active) setWslEnv(res.env);
      })
      .catch(() => {
        // Silent failure: do not block nodes view on non-Windows or legacy servers.
      });
    void api
      .listWslContainers()
      .then((res) => {
        updateCachedWslContainers(res.containers);
        if (active) setWslContainers(res.containers);
      })
      .catch(() => {
        // Silent failure.
      });
    return () => {
      active = false;
    };
  }, []);

  const runWslAction = async (
    nodeId: string,
    action: 'start' | 'stop' | 'restart' | 'recreate' | 'delete',
    fn: () => Promise<void>,
    successMsg: string,
  ) => {
    if (wslBusy[nodeId]) return;
    setWslBusy((prev) => ({ ...prev, [nodeId]: action }));
    try {
      await fn();
      await refreshWslContainers();
      onToast(successMsg);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setWslBusy((prev) => {
        const next = { ...prev };
        delete next[nodeId];
        return next;
      });
    }
  };

  /** Probe one or more CLI adapters on a node; each adapter settles independently. */
  const probeNodeCli = async (nodeId: string, adapterIds: string[]) => {
    if (adapterIds.length === 0) return;
    setCliProbes((prev) => {
      const next = { ...(prev[nodeId] ?? {}) };
      for (const adapterId of adapterIds) next[adapterId] = { loading: true, res: null, err: null };
      return { ...prev, [nodeId]: next };
    });
    await Promise.all(
      adapterIds.map(async (adapterId) => {
        let settled: CliProbeState;
        try {
          const res = await api.probeEngineCli({ adapterId, nodeId, discoverModels: true });
          settled = { loading: false, res, err: null };
        } catch (err) {
          settled = { loading: false, res: null, err: err instanceof Error ? err.message : String(err) };
        }
        setCliProbes((prev) => ({
          ...prev,
          [nodeId]: { ...(prev[nodeId] ?? {}), [adapterId]: settled },
        }));
      }),
    );
  };

  const openAddModal = () => {
    setEditingNodeId(null);
    setEndpoint('');
    setCustomName('');
    setProbePreview(null);
    setAutoSaving(false);
    setAutoSaveStatus(null);
    setEndpointError(null);
    setModalOpen(true);
  };

  const openEditModal = (n: NodeInfo) => {
    setEditingNodeId(n.id);
    setEndpoint(n.endpoint || '');
    setCustomName(n.name);
    setProbePreview(null);
    setAutoSaving(false);
    setAutoSaveStatus(null);
    setEndpointError(null);
    setModalOpen(true);
  };

  const harnessName = (id: string) =>
    harnesses.find((h) => h.id === id || h.adapterId === id)?.name ?? id;

  const handleTest = async () => {
    if (editingNodeId) {
      const urlError = validateEndpointUrl(endpoint);
      if (urlError) {
        setEndpointError(urlError);
        return;
      }
    }
    if (!endpoint.trim()) {
      onToast(t('测试连接需要填写节点地址'));
      return;
    }
    setTesting(true);
    setProbePreview(null);
    try {
      const res = await api.testRemoteNode(endpoint.trim());
      if (res.ok && res.info) {
        const info = res.info;
        if (!customName.trim()) setCustomName(info.name);
        const gpuTxt = info.metrics.gpu ? ` · GPU ${info.metrics.gpu.name}` : '';
        setProbePreview({
          ok: true,
          summary: `${info.specs.os} (${info.specs.runtime === 'docker' ? 'Docker' : 'Host'}) · ${info.specs.cpuLabel} · ${info.specs.ramTotalGb}GB RAM${gpuTxt}`,
          harnesses: info.harnesses,
        });
      } else {
        setProbePreview({ ok: false, summary: res.error || t('连接失败') });
      }
    } catch (err) {
      setProbePreview({ ok: false, summary: err instanceof Error ? err.message : String(err) });
    } finally {
      setTesting(false);
    }
  };

  const saveEditedNode = async (patch: {
    name?: string;
    endpoint?: string;
  }): Promise<boolean> => {
    if (!editingNodeId || autoSavingRef.current) return false;
    autoSavingRef.current = true;
    setAutoSaving(true);
    setAutoSaveStatus({ kind: 'saving', message: t('保存中…') });
    try {
      await onUpdateNode(editingNodeId, patch);
      setAutoSaveStatus({ kind: 'ok', message: t('已自动保存') });
      return true;
    } catch (err) {
      setAutoSaveStatus({
        kind: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
      return false;
    } finally {
      setAutoSaving(false);
      autoSavingRef.current = false;
    }
  };

  const commitEditedEndpoint = async () => {
    if (!editingNodeId) return;
    const next = endpoint.trim();
    const urlError = validateEndpointUrl(next);
    if (urlError) {
      setEndpointError(urlError);
      return;
    }
    setEndpointError(null);
    const savedNode = nodes.find((node) => node.id === editingNodeId);
    if (!savedNode || next === savedNode.endpoint) return;
    if (await saveEditedNode({ endpoint: next })) setEndpoint(next);
  };

  const commitEditedName = async () => {
    if (!editingNodeId) return;
    const next = customName.trim();
    if (!next) {
      setAutoSaveStatus({ kind: 'error', message: t('节点名称不能为空') });
      return;
    }
    const savedNode = nodes.find((node) => node.id === editingNodeId);
    if (!savedNode || next === savedNode.name) return;
    if (await saveEditedNode({ name: next })) setCustomName(next);
  };

  const handleSubmit = async () => {
    if (!endpoint.trim()) {
      onToast(t('请填写节点地址'));
      return;
    }
    setSaving(true);
    try {
      await onAddRemoteNode({
        endpoint: endpoint.trim(),
        name: customName.trim() || undefined,
      });
      setModalOpen(false);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      {!embedded && (
        <header className="topbar">
          <div className="topbar-left">
            <span className="topbar-title">{t('资源 · Nodes')}</span>
            <span className="chip">{t('{n} 节点', { n: nodes.length })}</span>
          </div>
          <div className="topbar-right">
            {wslEnv?.supported === true && (
              <button className="btn btn-sm" onClick={() => setWslModalOpen(true)}>
                {t('+ 新建 WSL 容器节点')}
              </button>
            )}
            <button className="btn btn-sm btn-primary" onClick={openAddModal}>
              {t('+ 添加远程节点')}
            </button>
            <button className="icon-btn" onClick={onClose} title={t('返回对话 (Esc)')}>
              ✕
            </button>
          </div>
        </header>
      )}

      <div className={embedded ? 'nodes-embedded' : 'page-scroll'}>
        <div className="page-container">
          {embedded && (
            <div className="settings-section-head">
              <div>
                <h2 className="settings-h2">{t('执行节点')}</h2>
                <p className="settings-sub">{t('管理本机与远程执行节点的接入与运行状态。')}</p>
              </div>
              <div className="nodes-header-actions">
                {wslEnv?.supported === true && (
                  <button className="btn" onClick={() => setWslModalOpen(true)}>
                    {t('+ 新建 WSL 容器节点')}
                  </button>
                )}
                <button className="btn btn-primary" onClick={openAddModal}>
                  {t('+ 添加远程节点')}
                </button>
              </div>
            </div>
          )}
          <div className="node-grid">
            {nodes.map((n) => {
              const ramTotal =
                n.specs.ramTotalGb > 0
                  ? n.specs.ramTotalGb
                  : n.metrics.ramUsedGb + n.metrics.ramFreeGb;
              const ramUsed =
                n.metrics.ramUsedGb > 0
                  ? n.metrics.ramUsedGb
                  : Math.max(0, ramTotal - n.metrics.ramFreeGb);
              const ramPct = ramTotal > 0 ? Math.round((ramUsed / ramTotal) * 100) : 0;
              const diskUsedPct =
                n.specs.diskTotalGb > 0 && n.specs.diskTotalGb >= n.metrics.diskFreeGb
                  ? Math.round(((n.specs.diskTotalGb - n.metrics.diskFreeGb) / n.specs.diskTotalGb) * 100)
                  : 0;
              const gpu = n.metrics.gpu;
              const metrics: MiniMetric[] = [
                {
                  label: t('CPU ({cpu})', { cpu: n.specs.cpuLabel }),
                  value: `${Math.round(n.metrics.cpuPct)}%`,
                  pct: n.metrics.cpuPct,
                },
                {
                  label: t('内存'),
                  value: `${ramUsed.toFixed(1)}/${Math.round(ramTotal)}G`,
                  pct: ramPct,
                },
              ];
              if (gpu) {
                metrics.push({
                  label: gpu.name,
                  value: `${gpu.utilPct}%`,
                  pct: gpu.utilPct,
                });
              }
              metrics.push({
                label: t('磁盘'),
                value: `${n.metrics.diskFreeGb.toFixed(0)}G ${t('闲')}`,
                pct: diskUsedPct,
              });
              // `workDir` is reported by newer node-daemons; typed locally until the
              // protocol schema exposes it, so this stays compatible across branches.
              const workDir = (n as NodeInfo & { workDir?: string | null }).workDir;
              const wslContainer = wslContainerByNodeId.get(n.id);
              const wslStatusView = wslContainer ? getWslContainerStatusView(wslContainer) : null;
              const wslActionBusy = wslBusy[n.id];
              const wslSurfaceAction = wslContainer ? getWslSurfaceAction(wslContainer) : null;
              const wslMenuOpen = openMenuNodeId === n.id;
              const wslInstanceAlert =
                wslContainer && (!wslContainer.sameInstance || wslContainer.runtimeState === 'missing');
              const runtimeLabel =
                n.specs.runtime === 'docker' ? 'Docker' : n.specs.runtime === 'wsl' ? 'WSL' : 'Host';
              const harnessNames = n.harnesses.map(harnessName);
              const harnessFullText = harnessNames.join(', ');
              const specSummary = `${n.specs.os} · ${runtimeLabel} · ${n.specs.arch}`;
              const fullSubtitleTitle = harnessFullText ? `${specSummary} · ${harnessFullText}` : specSummary;

              return (
                <div className="node-card" key={n.id} style={!n.enabled ? { opacity: 0.72 } : undefined}>
                  <div className="node-card-top">
                    <div className="node-head">
                      <div className="node-name">
                        <span
                          className={`dot ${
                            n.status === 'offline'
                              ? 'failed'
                              : n.metrics.cpuPct >= 85
                                ? 'danger'
                                : 'done'
                          }`}
                        />
                        <span className="node-name-text" title={n.name}>{n.name}</span>
                        <span className={`badge ${n.kind === 'remote' ? 'running' : 'neutral'}`}>
                          {n.kind === 'remote' ? t('远程') : t('本机')}
                        </span>
                        {!n.enabled && <span className="badge neutral">{t('已停用')}</span>}
                        {n.status === 'offline' ? (
                          <span className="badge danger">{t('离线')}</span>
                        ) : (
                          <span className="badge done">{t('在线')}</span>
                        )}
                      </div>
                      <div className="node-head-controls">
                        <label
                          className="switch"
                          title={n.enabled ? t('已启用：接受新任务（点击停用）') : t('已停用：不接受新任务（点击启用）')}
                        >
                          <input
                            type="checkbox"
                            checked={n.enabled}
                            onChange={(e) => void onUpdateNode(n.id, { enabled: e.target.checked })}
                          />
                          <span className="slider" />
                        </label>
                        <span className={`badge ${n.metrics.activeOperators > 0 ? 'running' : 'neutral'}`}>
                          {n.metrics.activeOperators > 0 ? t('运行 {n}', { n: n.metrics.activeOperators }) : t('空闲')}
                        </span>
                        {n.kind === 'remote' && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            title={t('编辑节点地址')}
                            onClick={() => openEditModal(n)}
                          >
                            {t('编辑')}
                          </button>
                        )}
                        {n.kind === 'remote' && !wslContainer && (
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost-danger"
                            title={t('移除远程节点')}
                            onClick={() => {
                              if (window.confirm(t('确定移除远程节点「{name}」吗？', { name: n.name }))) {
                                void onDeleteNode(n.id);
                              }
                            }}
                          >
                            {t('移除')}
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="node-spec-row" title={fullSubtitleTitle}>
                      <span className="node-spec-primary">{specSummary}</span>
                      {harnessNames.length > 0 && (
                        <>
                          <span className="node-spec-sep" aria-hidden="true">·</span>
                          <span className="node-spec-harnesses">{harnessFullText}</span>
                        </>
                      )}
                    </div>

                    {n.kind === 'remote' && (n.endpoint || workDir !== undefined) && (
                      <div className="node-meta-list">
                        {n.endpoint && (
                          <div className="node-meta-row">
                            <span className="node-meta-label">{t('地址')}</span>
                            <a
                              className="node-link node-path"
                              href={n.endpoint}
                              target="_blank"
                              rel="noopener noreferrer"
                              title={n.endpoint}
                            >
                              {n.endpoint}
                            </a>
                          </div>
                        )}
                        <div className="node-meta-row node-workdir">
                          <span className="node-meta-label">{t('工作目录')}</span>
                          {workDir ? (
                            <span className="node-meta-value">
                              <span className="node-path" title={workDir}>
                                {workDir}
                              </span>
                              <button
                                type="button"
                                className="node-copy-icon"
                                title={t('复制工作目录')}
                                aria-label={t('复制工作目录')}
                                onClick={() => {
                                  void navigator.clipboard?.writeText(workDir);
                                  onToast(t('已复制工作目录'));
                                }}
                              >
                                <CopyIcon />
                              </button>
                            </span>
                          ) : (
                            <span className="node-meta-placeholder">{t('等待节点上报')}</span>
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="rp-mini-grid">
                    {metrics.map((metric) => (
                      <div className="rp-mini-item" key={metric.label}>
                        <div className="rp-mini-top">
                          <span title={metric.label}>{metric.label}</span>
                          <span title={metric.value}>{metric.value}</span>
                        </div>
                        <div className="rp-mini-bar">
                          <span
                            className="rp-mini-fill"
                            data-level={metricLevel(metric.pct)}
                            style={{ width: `${Math.max(2, Math.min(100, metric.pct))}%` }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>

                  <CliProbeStrip
                    adapters={cliAdapters}
                    offline={n.status === 'offline'}
                    states={cliProbes[n.id] ?? EMPTY_CLI_PROBE_STATES}
                    onProbe={(adapterIds) => void probeNodeCli(n.id, adapterIds)}
                  />

                  {wslContainer && wslStatusView && (
                    <div className="wsl-node-panel">
                      <div className="wsl-node-head">
                        <div className="wsl-node-meta">
                          <span className={`badge ${wslStatusView.badgeClass}`}>{wslStatusView.label}</span>
                          <span className="wsl-node-distro" title={`WSL2 · ${wslContainer.wslDistro}`}>
                            WSL2 · {wslContainer.wslDistro}
                          </span>
                          <span
                            className="wsl-node-mono"
                            title={wslContainer.liveContainerId || wslContainer.containerId || wslContainer.containerName}
                          >
                            {shortContainerId(wslContainer)}
                          </span>
                          {wslContainer.recreateCount > 0 && (
                            <span className="badge neutral">
                              {t('已重建 {n} 次', { n: wslContainer.recreateCount })}
                            </span>
                          )}
                        </div>

                        <div
                          className="wsl-node-actions"
                          ref={wslMenuOpen ? openMenuRef : undefined}
                        >
                          {wslSurfaceAction === 'restart' && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={Boolean(wslActionBusy)}
                              title={t('重启容器（保留登录态）')}
                              onClick={() =>
                                void runWslAction(
                                  n.id,
                                  'restart',
                                  async () => {
                                    await api.restartWslContainer(n.id);
                                  },
                                  t('已重启容器「{name}」（已保留登录态）', { name: n.name }),
                                )
                              }
                            >
                              {wslActionBusy === 'restart' ? t('重启中…') : t('重启')}
                            </button>
                          )}
                          {wslSurfaceAction === 'start' && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={Boolean(wslActionBusy)}
                              title={t('启动容器')}
                              onClick={() =>
                                void runWslAction(
                                  n.id,
                                  'start',
                                  async () => {
                                    await api.startWslContainer(n.id);
                                  },
                                  t('已启动容器「{name}」', { name: n.name }),
                                )
                              }
                            >
                              {wslActionBusy === 'start' ? t('启动中…') : t('启动')}
                            </button>
                          )}

                          <div className="wsl-menu-anchor">
                            <button
                              type="button"
                              className="btn btn-sm wsl-menu-trigger"
                              disabled={Boolean(wslActionBusy)}
                              aria-haspopup="menu"
                              aria-expanded={wslMenuOpen}
                              aria-label={t('更多容器操作')}
                              title={t('更多容器操作')}
                              onClick={() =>
                                setOpenMenuNodeId((prev) => (prev === n.id ? null : n.id))
                              }
                            >
                              <MoreDotsIcon />
                            </button>

                            {wslMenuOpen && (
                              <div className="wsl-action-menu" role="menu">
                                {wslContainer.runtimeState === 'running' && (
                                  <button
                                    type="button"
                                    role="menuitem"
                                    className="wsl-menu-item"
                                    onClick={() => {
                                      setOpenMenuNodeId(null);
                                      void runWslAction(
                                        n.id,
                                        'stop',
                                        async () => {
                                          await api.stopWslContainer(n.id);
                                        },
                                        t('已停止容器「{name}」', { name: n.name }),
                                      );
                                    }}
                                  >
                                    <span className="wsl-menu-item-label">
                                      {wslActionBusy === 'stop' ? t('停止中…') : t('停止')}
                                    </span>
                                  </button>
                                )}
                                <button
                                  type="button"
                                  role="menuitem"
                                  className="wsl-menu-item"
                                  title={t('销毁旧容器并复用同一节点 ID 拉起全新环境，订阅 CLI 需重新登录')}
                                  onClick={() => {
                                    setOpenMenuNodeId(null);
                                    if (
                                      window.confirm(
                                        t('确定重建容器「{name}」吗？销毁旧容器并复用同一节点 ID 拉起全新环境，订阅 CLI 需重新登录。', {
                                          name: n.name,
                                        }),
                                      )
                                    ) {
                                      void runWslAction(
                                        n.id,
                                        'recreate',
                                        async () => {
                                          await api.recreateWslContainer(n.id);
                                        },
                                        t('已重建容器「{name}」', { name: n.name }),
                                      );
                                    }
                                  }}
                                >
                                  <span className="wsl-menu-item-label">
                                    {wslActionBusy === 'recreate' ? t('重建中…') : t('重建')}
                                  </span>
                                  <span className="wsl-menu-item-sub">{t('清空登录态')}</span>
                                </button>
                                <div className="wsl-menu-sep" role="separator" />
                                <button
                                  type="button"
                                  role="menuitem"
                                  className="wsl-menu-item danger"
                                  title={t('移除 WSL 容器节点并清理 Docker 容器')}
                                  onClick={() => {
                                    setOpenMenuNodeId(null);
                                    if (
                                      window.confirm(
                                        t('确定移除 WSL 容器节点「{name}」吗？将同时清理对应 Docker 容器与节点记录。', {
                                          name: n.name,
                                        }),
                                      )
                                    ) {
                                      void runWslAction(
                                        n.id,
                                        'delete',
                                        async () => {
                                          await api.deleteWslContainer(n.id);
                                        },
                                        t('已移除 WSL 容器节点「{name}」', { name: n.name }),
                                      );
                                    }
                                  }}
                                >
                                  <span className="wsl-menu-item-label">
                                    {wslActionBusy === 'delete' ? t('移除中…') : t('移除容器')}
                                  </span>
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                      </div>

                      {wslInstanceAlert && (
                        <div className="wsl-node-warn">
                          {t('容器实例已变更或丢失，请重建恢复；订阅 CLI 需重新登录')}
                        </div>
                      )}

                      {wslContainer.loginCommands.length > 0 && (
                        <div className="wsl-login-strip">
                          <span className="wsl-login-label">{t('终端登录')}</span>
                          <div className="wsl-login-chips">
                            {wslContainer.loginCommands.map((item) => {
                              const cliLabel = getWslCliLabel(item.cli);
                              return (
                                <button
                                  key={`${wslContainer.nodeId}-${item.cli}`}
                                  type="button"
                                  className="wsl-login-chip"
                                  title={item.command}
                                  aria-label={t('复制 {cli} 登录命令', { cli: cliLabel })}
                                  onClick={() => {
                                    void navigator.clipboard?.writeText(item.command);
                                    onToast(t('已复制终端登录命令'));
                                  }}
                                >
                                  <span className="wsl-login-chip-text">{cliLabel}</span>
                                  <CopyIcon />
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {(() => {
                        const mountSummary = formatWslMountedProjectsSummary(
                          wslContainer.mountedProjectIds ?? n.mountedProjectIds,
                          projects,
                        );
                        return (
                          <div className="wsl-mounts-row">
                            <span className="node-meta-label">{t('挂载项目')}</span>
                            <span
                              className={`wsl-mounts-summary${mountSummary.isEmpty ? ' is-empty' : ''}`}
                              title={mountSummary.titleText}
                            >
                              {mountSummary.summaryText}
                            </span>
                            <button
                              type="button"
                              className="btn btn-sm wsl-mounts-btn"
                              disabled={Boolean(wslActionBusy)}
                              onClick={() => setMountModalNodeId(n.id)}
                            >
                              {t('配置')}
                            </button>
                          </div>
                        );
                      })()}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* ==================== MODAL: ADD / EDIT REMOTE NODE ==================== */}
      {modalOpen && (
        <div className="backdrop" onClick={() => setModalOpen(false)}>
          <div className="modal" style={{ maxWidth: 520 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <span>{editingNodeId ? t('编辑远程节点') : t('添加远程节点（Windows / Linux Docker）')}</span>
              <button className="icon-btn" onClick={() => setModalOpen(false)}>
                ✕
              </button>
            </div>
            <div className="modal-body" style={{ gap: 12 }}>
              <div className="settings-field">
                <label className="field-label">{t('节点地址（IP:端口，从远端状态页复制）')}</label>
                <input
                  autoFocus
                  className="note-input"
                  placeholder="http://192.168.1.50:28731"
                  value={endpoint}
                  onChange={(e) => setEndpoint(e.target.value)}
                  onBlur={() => void commitEditedEndpoint()}
                />
                {endpointError && (
                  <div className="model-test-result err" style={{ marginLeft: 0 }}>
                    <span className="model-test-text">{endpointError}</span>
                  </div>
                )}
              </div>

              <div className="settings-field">
                <label className="field-label">{t('节点名称（可选）')}</label>
                <input
                  className="note-input"
                  placeholder={t('留空自动读取远端主机名')}
                  value={customName}
                  onChange={(e) => setCustomName(e.target.value)}
                  onBlur={() => void commitEditedName()}
                />
              </div>

              {autoSaveStatus && (
                <div className={`model-test-result ${autoSaveStatus.kind === 'error' ? 'err' : ''}`} style={{ marginLeft: 0 }}>
                  <span className="model-test-text">{autoSaveStatus.message}</span>
                </div>
              )}

              {probePreview && (
                <div className={`model-test-result ${probePreview.ok ? 'ok' : 'err'}`} style={{ marginLeft: 0 }}>
                  <span className={`dot ${probePreview.ok ? 'done' : 'failed'}`} />
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <span className="model-test-text">{probePreview.summary}</span>
                    {probePreview.harnesses && probePreview.harnesses.length > 0 && (
                      <span className="empty-note">
                        {t('可用引擎：{list}', { list: probePreview.harnesses.join(', ') })}
                      </span>
                    )}
                  </div>
                </div>
              )}
            </div>
            <div className="modal-foot">
              <button className="btn" disabled={testing || autoSaving || saving} onClick={() => void handleTest()}>
                {testing ? t('检测中...') : t('测试连接')}
              </button>
              <div style={{ flex: 1 }} />
              {editingNodeId ? (
                <button className="btn" disabled={autoSaving} onClick={() => setModalOpen(false)}>
                  {t('完成')}
                </button>
              ) : (
                <>
                  <button className="btn" onClick={() => setModalOpen(false)}>
                    {t('取消')}
                  </button>
                  <button className="btn btn-primary" disabled={saving} onClick={() => void handleSubmit()}>
                    {saving ? t('保存中...') : t('接入节点')}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
      <WslContainerModal
        open={wslModalOpen}
        env={wslEnv}
        projects={projects}
        onClose={() => setWslModalOpen(false)}
        onCreated={async () => {
          await refreshWslContainers();
        }}
        onToast={onToast}
      />
      <WslMountsModal
        open={Boolean(mountModalNodeId)}
        container={mountModalNodeId ? (wslContainerByNodeId.get(mountModalNodeId) ?? null) : null}
        projects={projects}
        onClose={() => setMountModalNodeId(null)}
        onSaved={async () => {
          await refreshWslContainers();
        }}
        onToast={onToast}
      />
    </>
  );
}
