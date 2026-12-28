import { useEffect, useState } from 'react';
import { WSL_CONTAINER_CLI_ORDER } from '@super-agent/protocol';
import type {
  CreateWslContainerRequest,
  NodeInfo,
  WslContainerCliId,
  WslDistroInfo,
  WslEnvStatus,
  WslManagedContainer,
} from '@super-agent/protocol';
import { api } from '../api.ts';
import { t, useLang } from '../i18n/index.ts';
import '../styles/wsl-containers.css';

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
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const usableDistros = (env?.distros ?? []).filter(isUsableWslDistro);
  const selectedDistroInfo = (env?.distros ?? []).find((d) => d.name === wslDistro) ?? null;

  useEffect(() => {
    if (!open) return;
    setName('');
    setPortText('');
    setSelectedClis([]);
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
