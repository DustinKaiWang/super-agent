import { useRef, useState } from 'react';
import type { HarnessConfig, NodeInfo } from '@super-agent/protocol';
import { api } from '../api.ts';
import { t, useLang } from '../i18n/index.ts';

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

interface NodesViewProps {
  nodes: NodeInfo[];
  harnesses: HarnessConfig[];
  onUpdateNode: (
    nodeId: string,
    patch: {
      name?: string;
      endpoint?: string;
      token?: string;
      note?: string;
      enabled?: boolean;
    },
  ) => Promise<void> | void;
  onAddRemoteNode: (body: {
    endpoint: string;
    token?: string;
    name?: string;
    note?: string;
  }) => Promise<void>;
  onDeleteNode: (nodeId: string) => Promise<void>;
  onToast: (msg: string) => void;
  onClose: () => void;
  /** Render inside the settings page: hide the standalone topbar/full-page wrapper. */
  embedded?: boolean;
}

export function NodesView({
  nodes,
  harnesses,
  onUpdateNode,
  onAddRemoteNode,
  onDeleteNode,
  onToast,
  onClose,
  embedded = false,
}: NodesViewProps) {
  useLang();
  const [modalOpen, setModalOpen] = useState(false);
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
  const [endpoint, setEndpoint] = useState('');
  const [customName, setCustomName] = useState('');
  const [customNote, setCustomNote] = useState('');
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

  const openAddModal = () => {
    setEditingNodeId(null);
    setEndpoint('');
    setCustomName('');
    setCustomNote('');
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
    setCustomNote(n.note);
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
    note?: string;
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

  const commitEditedNote = async () => {
    if (!editingNodeId) return;
    const next = customNote.trim();
    const savedNode = nodes.find((node) => node.id === editingNodeId);
    if (!savedNode || next === savedNode.note) return;
    if (await saveEditedNode({ note: next })) setCustomNote(next);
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
        note: customNote.trim() || undefined,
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
              <button className="btn btn-primary" onClick={openAddModal}>
                {t('+ 添加远程节点')}
              </button>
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

              return (
                <div className="node-card" key={n.id} style={!n.enabled ? { opacity: 0.72 } : undefined}>
                  <div className="node-head">
                    <div style={{ minWidth: 0 }}>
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
                        <span>{n.name}</span>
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
                      <div className="node-meta">
                        {n.specs.os} · {n.specs.runtime === 'docker' ? 'Docker' : n.specs.runtime === 'wsl' ? 'WSL' : 'Host'} · {n.specs.arch}
                        {n.harnesses.length > 0 ? ` · ${n.harnesses.map(harnessName).join(', ')}` : ''}
                      </div>
                      {n.kind === 'remote' && n.endpoint && (
                        <div className="node-meta">
                          <a
                            className="node-link"
                            href={n.endpoint}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {n.endpoint}
                          </a>
                        </div>
                      )}
                      {n.kind === 'remote' && (
                        <div className="node-meta node-workdir">
                          <span>{t('工作目录：')}</span>
                          {workDir ? (
                            <>
                              <span className="node-path" title={workDir}>
                                {workDir}
                              </span>
                              <button
                                className="btn btn-sm node-copy-btn"
                                title={t('复制工作目录')}
                                onClick={() => {
                                  void navigator.clipboard?.writeText(workDir);
                                  onToast(t('已复制工作目录'));
                                }}
                              >
                                {t('复制')}
                              </button>
                            </>
                          ) : (
                            <span>{t('等待节点上报')}</span>
                          )}
                        </div>
                      )}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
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
                        <>
                          <button
                            className="btn btn-sm"
                            title={t('编辑节点地址')}
                            onClick={() => openEditModal(n)}
                          >
                            {t('编辑')}
                          </button>
                          <button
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
                        </>
                      )}
                    </div>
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

                  <div className="field">
                    <label>{t('路由备注')}</label>
                    <input
                      className="note-input"
                      defaultValue={n.note}
                      onBlur={(e) => {
                        if (e.target.value !== n.note) onUpdateNode(n.id, { note: e.target.value });
                      }}
                    />
                  </div>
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

              <div className="settings-two-col">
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
                <div className="settings-field">
                  <label className="field-label">{t('路由备注（可选）')}</label>
                  <input
                    className="note-input"
                    placeholder={t('如 局域网 GPU 机 / 已登 Claude Pro')}
                    value={customNote}
                    onChange={(e) => setCustomNote(e.target.value)}
                    onBlur={() => void commitEditedNote()}
                  />
                </div>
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
    </>
  );
}
