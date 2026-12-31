import { useEffect, useMemo, useState } from 'react';
import { GLOBAL_PROJECT_ID, WSL_CONTAINER_CLI_ORDER } from '@super-agent/protocol';
import type {
  CreateWslContainerRequest,
  NodeInfo,
  Project,
  WslContainerCliId,
  WslDistroInfo,
  WslEnvStatus,
  WslManagedContainer,
} from '@super-agent/protocol';
import { api } from '../api.ts';
import { t, useLang } from '../i18n/index.ts';
import '../styles/wsl-containers.css';

export type WslMountProjectOption = Pick<Project, 'id' | 'name' | 'repoPath'>;

export function filterMountableProjects(
  projects: readonly WslMountProjectOption[] | undefined,
): WslMountProjectOption[] {
  if (!projects || projects.length === 0) return [];
  return projects.filter((p) => p.id && p.id !== GLOBAL_PROJECT_ID);
}

export interface WslMountedProjectsSummary {
  count: number;
  summaryText: string;
  titleText: string;
  isEmpty: boolean;
}

export function formatWslMountedProjectsSummary(
  mountedProjectIds: readonly string[] | undefined,
  projects: readonly WslMountProjectOption[] | undefined,
): WslMountedProjectsSummary {
  const ids = Array.from(new Set((mountedProjectIds ?? []).filter(Boolean)));
  if (ids.length === 0) {
    return {
      count: 0,
      summaryText: t('未挂载（暂不可用）'),
      titleText: t('未挂载任何项目，请在右侧点击「配置」挂载后使用'),
      isEmpty: true,
    };
  }
  const byId = new Map((projects ?? []).map((p) => [p.id, p]));
  const names = ids.map((id) => byId.get(id)?.name?.trim() || id);
  const titleLines = ids.map((id) => {
    const project = byId.get(id);
    if (!project) return id;
    return project.repoPath ? `${project.name} (${project.repoPath})` : project.name;
  });
  return {
    count: ids.length,
    summaryText: `${t('{count} 个项目', { count: ids.length })} · ${names.join('、')}`,
    titleText: titleLines.join('\n'),
    isEmpty: false,
  };
}

export interface WslProjectMountListProps {
  projects: readonly WslMountProjectOption[];
  selectedIds: readonly string[];
  disabled?: boolean;
  onToggle: (projectId: string) => void;
}

export function WslProjectMountList({
  projects,
  selectedIds,
  disabled = false,
  onToggle,
}: WslProjectMountListProps) {
  useLang();
  const mountable = useMemo(() => filterMountableProjects(projects), [projects]);
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  if (mountable.length === 0) {
    return (
      <div className="wsl-mount-empty">
        {t('暂无可挂载项目，请先在侧栏添加项目。')}
      </div>
    );
  }

  return (
    <div className="wsl-mount-list" role="group" aria-label={t('挂载项目（只读）')}>
      {mountable.map((project) => {
        const checked = selectedSet.has(project.id);
        const title = project.repoPath ? `${project.name} · ${project.repoPath}` : project.name;
        return (
          <label
            key={project.id}
            className={`wsl-mount-item${checked ? ' selected' : ''}${disabled ? ' is-disabled' : ''}`}
            title={title}
          >
            <input
              type="checkbox"
              className="wsl-mount-checkbox"
              checked={checked}
              disabled={disabled}
              onChange={() => onToggle(project.id)}
            />
            <span className="wsl-mount-text">
              <span className="wsl-mount-name" title={project.name}>
                {project.name}
              </span>
              {project.repoPath && (
                <span className="wsl-mount-path" title={project.repoPath}>
                  {project.repoPath}
                </span>
              )}
            </span>
          </label>
        );
      })}
    </div>
  );
}

export function isUsableWslDistro(distro: WslDistroInfo): boolean {
  return distro.version === 2 && distro.dockerAvailable;
}

export function getWslDistroReason(distro: WslDistroInfo): string {
  if (distro.version !== 2) {
    return t('WSL{v}（需升级为 WSL2）', { v: distro.version });
  }
  if (distro.dockerAvailable) {
    return distro.dockerVersion ? `Docker ${distro.dockerVersion}` : t('Docker 可用');
  }
  return distro.dockerError?.trim() || t('未检测到 Docker');
}

export function getDefaultUsableDistro(env: WslEnvStatus | null): string {
  if (!env || env.distros.length === 0) return '';
  const usable = env.distros.filter(isUsableWslDistro);
  if (usable.length === 0) return '';
  if (env.defaultDistro && usable.some((d) => d.name === env.defaultDistro)) {
    return env.defaultDistro;
  }
  const flaggedDefault = usable.find((d) => d.isDefault);
  return flaggedDefault?.name ?? usable[0]!.name;
}

export function getWslCliLabel(cli: WslContainerCliId): string {
  switch (cli) {
    case 'claude-code':
      return 'Claude Code';
    case 'codex':
      return 'Codex';
    case 'grok-build':
      return 'Grok Build';
  }
}

export function getWslCliDesc(cli: WslContainerCliId): string {
  switch (cli) {
    case 'claude-code':
      return t('预装 @anthropic-ai/claude-code CLI');
    case 'codex':
      return t('预装 @openai/codex CLI');
    case 'grok-build':
      return t('预装 Grok Build CLI');
  }
}

export function parseOptionalPort(raw: string): { port?: number; error: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { error: null };
  if (!/^\d+$/.test(trimmed)) {
    return { error: t('端口必须是 1024–65535 之间的整数') };
  }
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < 1024 || num > 65535) {
    return { error: t('端口必须是 1024–65535 之间的整数') };
  }
  return { port: num, error: null };
}

export interface WslContainerModalProps {
  open: boolean;
  env: WslEnvStatus | null;
  projects?: readonly WslMountProjectOption[];
  onClose: () => void;
  onCreated: (result: { container: WslManagedContainer; node: NodeInfo }) => Promise<void> | void;
  onToast: (msg: string) => void;
  createContainer?: (
    body: CreateWslContainerRequest,
  ) => Promise<{ container: WslManagedContainer; node: NodeInfo }>;
}

export function WslContainerModal({
  open,
  env,
  projects,
  onClose,
  onCreated,
  onToast,
  createContainer,
}: WslContainerModalProps) {
  useLang();
  const [name, setName] = useState('');
  const [wslDistro, setWslDistro] = useState('');
  const [portText, setPortText] = useState('');
  const [selectedClis, setSelectedClis] = useState<WslContainerCliId[]>([]);
  const [mountedProjectIds, setMountedProjectIds] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const usableDistros = (env?.distros ?? []).filter(isUsableWslDistro);
  const selectedDistroInfo = (env?.distros ?? []).find((d) => d.name === wslDistro) ?? null;

  useEffect(() => {
    if (!open) return;
    setName('');
    setPortText('');
    setSelectedClis([]);
    setMountedProjectIds([]);
    setError(null);
    setSubmitting(false);
    setWslDistro(getDefaultUsableDistro(env));
  }, [open, env]);

  if (!open) return null;

  const toggleCli = (cli: WslContainerCliId) => {
    setSelectedClis((prev) =>
      prev.includes(cli) ? prev.filter((item) => item !== cli) : [...prev, cli],
    );
  };

  const toggleProject = (projectId: string) => {
    setMountedProjectIds((prev) =>
      prev.includes(projectId) ? prev.filter((id) => id !== projectId) : [...prev, projectId],
    );
  };

  const canCreate =
    !submitting &&
    Boolean(env?.wslAvailable) &&
    usableDistros.length > 0 &&
    (Boolean(env?.linuxNodeAppReady) || Boolean(env?.canAutoBuildLinuxNodeApp));

  const handleSubmit = async () => {
    if (submitting) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError(t('请输入节点名称'));
      return;
    }
    if (!wslDistro) {
      setError(t('请选择包含 Docker 的 WSL2 发行版'));
      return;
    }
    const { port, error: portError } = parseOptionalPort(portText);
    if (portError) {
      setError(portError);
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const fn = createContainer ?? api.createWslContainer;
      const res = await fn({
        name: trimmedName,
        wslDistro,
        clis: selectedClis,
        ...(mountedProjectIds.length > 0 ? { mountedProjectIds } : {}),
        ...(port !== undefined ? { port } : {}),
      });
      await onCreated(res);
      onToast(t('已创建 WSL 容器节点「{name}」', { name: res.container.name }));
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="backdrop" onClick={() => { if (!submitting) onClose(); }}>
      <div className="modal wsl-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span>{t('新建 WSL 容器节点')}</span>
          <button
            type="button"
            className="icon-btn"
            disabled={submitting}
            onClick={onClose}
            aria-label={t('关闭')}
          >
            ✕
          </button>
        </div>

        <div className="modal-body">
          <div className="wsl-modal-notice">
            {t('零宿主机持久卷 · 支持重启保留登录态 / 一键重建恢复纯净环境')}
          </div>

          {env && !env.wslAvailable && (
            <div className="wsl-modal-notice warn">
              {env.error?.trim() || t('当前系统未检测到可用的 WSL2 环境')}
            </div>
          )}

          {env && env.wslAvailable && usableDistros.length === 0 && (
            <div className="wsl-modal-notice warn">
              {t('未检测到包含 Docker 的 WSL2 发行版，请先在 WSL2 中安装并启动 Docker。')}
            </div>
          )}

          {env && !env.linuxNodeAppReady && env.canAutoBuildLinuxNodeApp && (
            <div className="wsl-modal-notice info">
              {t('首次创建将自动准备 Linux Node 运行时')}
            </div>
          )}

          {env && !env.linuxNodeAppReady && !env.canAutoBuildLinuxNodeApp && (
            <div className="wsl-modal-notice warn">
              {t('Linux Node 运行时未就绪，且当前环境不支持自动构建。')}
            </div>
          )}

          <div className="field">
            <label htmlFor="wsl-distro-select">{t('WSL2 发行版')}</label>
            <select
              id="wsl-distro-select"
              className="note-input"
              value={wslDistro}
              disabled={submitting || !env?.wslAvailable || env.distros.length === 0}
              onChange={(e) => setWslDistro(e.target.value)}
            >
              {!env || env.distros.length === 0 ? (
                <option value="">{t('暂无可用发行版')}</option>
              ) : (
                env.distros.map((d) => {
                  const usable = isUsableWslDistro(d);
                  const reason = getWslDistroReason(d);
                  return (
                    <option key={d.name} value={d.name} disabled={!usable}>
                      {d.name}
                      {d.isDefault ? ` (${t('默认')})` : ''} · {reason}
                    </option>
                  );
                })
              )}
            </select>
            {selectedDistroInfo && (
              <span className="wsl-distro-hint" title={getWslDistroReason(selectedDistroInfo)}>
                {getWslDistroReason(selectedDistroInfo)}
              </span>
            )}
          </div>

          <div className="field">
            <label htmlFor="wsl-node-name">{t('节点名称')}</label>
            <input
              id="wsl-node-name"
              autoFocus
              className="note-input"
              placeholder={t('WSL Claude 容器')}
              value={name}
              disabled={submitting}
              maxLength={80}
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          <div className="field">
            <label htmlFor="wsl-node-port">{t('端口（可选）')}</label>
            <input
              id="wsl-node-port"
              className="note-input"
              inputMode="numeric"
              placeholder={t('留空自动分配（28732+）')}
              value={portText}
              disabled={submitting}
              onChange={(e) => setPortText(e.target.value)}
            />
          </div>

          <div className="field">
            <label>{t('按需预装 CLI（可多选）')}</label>
            <div className="wsl-cli-grid">
              {WSL_CONTAINER_CLI_ORDER.map((cli) => {
                const selected = selectedClis.includes(cli);
                return (
                  <button
                    key={cli}
                    type="button"
                    className={`wsl-cli-card${selected ? ' selected' : ''}`}
                    aria-pressed={selected}
                    disabled={submitting}
                    onClick={() => toggleCli(cli)}
                  >
                    <span className="wsl-cli-check" aria-hidden="true">
                      ✓
                    </span>
                    <span className="wsl-cli-card-main">
                      <span className="wsl-cli-card-name">{getWslCliLabel(cli)}</span>
                      <span className="wsl-cli-card-desc">{getWslCliDesc(cli)}</span>
                    </span>
                  </button>
                );
              })}
            </div>
            <span className="field-hint">
              {t('不勾选则仅运行内置 Pi SDK，镜像最轻')}
            </span>
          </div>

          <div className="field">
            <label>{t('挂载项目（只读，可多选）')}</label>
            <WslProjectMountList
              projects={projects ?? []}
              selectedIds={mountedProjectIds}
              disabled={submitting}
              onToggle={toggleProject}
            />
            <span className="field-hint">
              {t('仅已挂载的项目可使用该容器的 Harness（Commander 与 Operator）；只读挂载供 Commander 实时查看全部文件与 Git，Operator 仍走容器隔离工作区')}
            </span>
          </div>

          {error && <div className="modal-error">{error}</div>}
        </div>

        <div className="modal-foot">
          <button
            type="button"
            className="btn"
            disabled={submitting}
            onClick={onClose}
          >
            {t('取消')}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!canCreate}
            onClick={() => void handleSubmit()}
          >
            {submitting ? t('创建中…') : t('创建容器节点')}
          </button>
        </div>
      </div>
    </div>
  );
}

export interface WslMountsModalProps {
  open: boolean;
  container: WslManagedContainer | null;
  projects?: readonly WslMountProjectOption[];
  onClose: () => void;
  onSaved: (container: WslManagedContainer) => Promise<void> | void;
  onToast: (msg: string) => void;
  updateMounts?: (
    nodeId: string,
    mountedProjectIds: string[],
  ) => Promise<{ container: WslManagedContainer }>;
}

export function WslMountsModal({
  open,
  container,
  projects,
  onClose,
  onSaved,
  onToast,
  updateMounts,
}: WslMountsModalProps) {
  useLang();
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !container) return;
    setSelectedIds(Array.from(new Set(container.mountedProjectIds ?? [])));
    setSaving(false);
    setError(null);
  }, [open, container]);

  if (!open || !container) return null;

  const toggleProject = (projectId: string) => {
    setSelectedIds((prev) =>
      prev.includes(projectId) ? prev.filter((id) => id !== projectId) : [...prev, projectId],
    );
  };

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const fn = updateMounts ?? api.updateWslContainerMounts;
      const res = await fn(container.nodeId, selectedIds);
      await onSaved(res.container);
      onToast(
        t('已更新「{name}」的项目挂载（{count} 个）', {
          name: container.name,
          count: res.container.mountedProjectIds.length,
        }),
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="backdrop" onClick={() => { if (!saving) onClose(); }}>
      <div
        className="modal wsl-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('管理挂载项目')}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <span>{t('管理挂载项目 · {name}', { name: container.name })}</span>
          <button
            type="button"
            className="icon-btn"
            disabled={saving}
            onClick={onClose}
            aria-label={t('关闭')}
          >
            ✕
          </button>
        </div>

        <div className="modal-body">
          <div className="wsl-modal-notice info">
            {t('保存后将自动重建容器约 2–3 秒，订阅登录态保留')}
          </div>

          <div className="field">
            <label>{t('挂载项目（只读，可多选）')}</label>
            <WslProjectMountList
              projects={projects ?? []}
              selectedIds={selectedIds}
              disabled={saving}
              onToggle={toggleProject}
            />
            <span className="field-hint">
              {t('仅已挂载的项目可使用该容器的 Harness（Commander 与 Operator）；只读挂载供 Commander 实时查看全部文件与 Git，Operator 仍走容器隔离工作区')}
            </span>
          </div>

          {error && <div className="modal-error">{error}</div>}
        </div>

        <div className="modal-foot">
          <button
            type="button"
            className="btn"
            disabled={saving}
            onClick={onClose}
          >
            {t('取消')}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            {saving ? t('保存并重建中…') : t('保存')}
          </button>
        </div>
      </div>
    </div>
  );
}
