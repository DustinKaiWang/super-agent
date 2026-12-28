import { useEffect, useRef, useState } from 'react';
import type { FeishuAsrProvider } from '@super-agent/protocol';
import { api } from '../api.ts';
import { t, useLang } from '../i18n/index.ts';
import './channels-view.css';

/* ============================================================
   ChannelsView — message channel settings (Feishu long connection)
   Wave 1 standalone component: NOT yet mounted into SettingsView.
   Wave 2 will drop <ChannelsView {...props} /> into a settings pane
   without any change to this file.
   ============================================================ */

export type FeishuConnectionState =
  | 'disabled'
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'error';

export interface FeishuChannelStatusView {
  channel: 'feishu';
  enabled: boolean;
  appId: string;
  hasAppSecret: boolean;
  state: FeishuConnectionState;
  lastError: string | null;
  connectedAt: string | null;
  allowedOpenIds: string[];
  primaryChatId: string | null;
  notifyPatrolWarnings: boolean;
  pairingCode: string | null;
  pairingCodeExpiresAt: string | null;
  asrProvider: FeishuAsrProvider;
  asrBaseUrl: string;
  hasAsrApiKey: boolean;
  asrModel: string;
}

export interface FeishuChannelSavePayload {
  enabled?: boolean;
  appId?: string;
  /** Empty/undefined keeps the already stored secret. */
  appSecret?: string;
  notifyPatrolWarnings?: boolean;
  asrProvider?: FeishuAsrProvider;
  asrBaseUrl?: string;
  /** Only sent when the user typed a new key; empty keeps the stored one. */
  asrApiKey?: string;
  asrModel?: string;
}

/** Exact scope payload for Feishu Open Platform "batch import permissions". */
const FEISHU_IMPORT_SCOPES_JSON = `{
  "scopes": {
    "tenant": [
      "im:message",
      "im:message:readonly",
      "im:message:send_as_bot",
      "im:message:update",
      "im:message.reactions:write_only",
      "im:resource",
      "cardkit:card:write",
      "speech_to_text:speech"
    ],
    "user": []
  }
}`;

export interface ChannelsViewProps {
  feishu: FeishuChannelStatusView | null;
  loading?: boolean;
  saving?: boolean;
  onSaveFeishu: (payload: FeishuChannelSavePayload) => Promise<void>;
  onRefresh: () => Promise<void>;
  onRegeneratePairingCode: () => Promise<void>;
  onUnbindOpenId: (openId: string) => Promise<void>;
  onCopyText?: (text: string, toastLabel?: string) => void;
}

/** Badge (dot + label) for each connection state. */
function connectionBadge(state: FeishuConnectionState): { label: string; cls: string } {
  switch (state) {
    case 'connected':
      return { label: t('已连接'), cls: 'ok' };
    case 'connecting':
      return { label: t('连接中'), cls: 'busy' };
    case 'error':
      return { label: t('连接异常'), cls: 'bad' };
    case 'disabled':
      return { label: t('未启用'), cls: 'idle' };
    default:
      return { label: t('未连接'), cls: 'idle' };
  }
}

function formatExpiry(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString();
}

type SaveStatus = { kind: 'saving' | 'ok' | 'error'; message: string } | null;

function isFeishuAppId(value: string): boolean {
  return /^cli_[A-Za-z0-9_-]+$/.test(value);
}

export function ChannelsView({
  feishu,
  loading = false,
  saving = false,
  onRefresh,
  onRegeneratePairingCode,
  onUnbindOpenId,
  onCopyText,
}: ChannelsViewProps) {
  useLang();

  const [appId, setAppId] = useState('');
  const [appSecret, setAppSecret] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [toggling] = useState(false);
  const [notify, setNotify] = useState(false);
  const [savingLocal, setSavingLocal] = useState(false);
  const [appIdError, setAppIdError] = useState<string | null>(null);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>(null);
  const savingRef = useRef(false);
  const [regenerating, setRegenerating] = useState(false);
  const [unbinding, setUnbinding] = useState<string | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);
  const [asrProvider, setAsrProvider] = useState<FeishuAsrProvider>('feishu');
  const [asrBaseUrl, setAsrBaseUrl] = useState('');
  const [asrModel, setAsrModel] = useState('');
  const [asrApiKey, setAsrApiKey] = useState('');

  // Sync the form with the loaded status (initial load + manual refresh).
  // Local edits between refreshes stay untouched.
  useEffect(() => {
    if (!feishu) return;
    setAppId(feishu.appId);
    setNotify(feishu.notifyPatrolWarnings);
    setAsrProvider(feishu.asrProvider ?? 'feishu');
    setAsrBaseUrl(feishu.asrBaseUrl ?? '');
    setAsrModel(feishu.asrModel ?? '');
  }, [
    feishu?.appId,
    feishu?.notifyPatrolWarnings,
    feishu?.asrProvider,
    feishu?.asrBaseUrl,
    feishu?.asrModel,
  ]); // eslint-disable-line react-hooks/exhaustive-deps

  const busy = saving || savingLocal || toggling;

  const saveChannel = async (
    payload: Parameters<typeof api.updateFeishuChannel>[0],
  ): Promise<boolean> => {
    if (savingRef.current) return false;
    savingRef.current = true;
    setSavingLocal(true);
    setSaveStatus({ kind: 'saving', message: t('保存中…') });
    try {
      await api.updateFeishuChannel(payload);
      setSaveStatus({ kind: 'ok', message: t('已自动保存') });
      await onRefresh();
      return true;
    } catch (err) {
      setSaveStatus({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
      return false;
    } finally {
      setSavingLocal(false);
      savingRef.current = false;
    }
  };

  const commitAppId = async () => {
    const next = appId.trim();
    if (!next) {
      const savedAppId = feishu?.appId.trim() ?? '';
      if (!feishu?.enabled && !savedAppId) {
        setAppIdError(null);
        return;
      }
      setAppIdError(t('App ID 不能为空'));
      return;
    }
    if (!isFeishuAppId(next)) {
      setAppIdError(t('App ID 需以 cli_ 开头'));
      return;
    }
    setAppIdError(null);
    if (!feishu || next === feishu.appId.trim()) return;
    await saveChannel({ appId: next });
  };

  const commitAppSecret = async () => {
    const next = appSecret.trim();
    if (!next || !feishu) return;
    if (await saveChannel({ appSecret: next })) {
      setAppSecret('');
      setShowSecret(false);
    }
  };

  const handleToggleEnabled = async (next: boolean) => {
    await saveChannel({ enabled: next });
  };

  const handleToggleNotify = async (next: boolean) => {
    setNotify(next);
    if (!(await saveChannel({ notifyPatrolWarnings: next }))) {
      setNotify(!next);
    }
  };

  const handleSelectAsrProvider = async (next: FeishuAsrProvider) => {
    if (next === asrProvider) return;
    const prev = asrProvider;
    setAsrProvider(next);
    if (!(await saveChannel({ asrProvider: next }))) {
      setAsrProvider(prev);
    }
  };

  const commitAsrBaseUrl = async () => {
    const next = asrBaseUrl.trim();
    if (!feishu) return;
    if (next === (feishu.asrBaseUrl ?? '').trim()) return;
    await saveChannel({ asrBaseUrl: next });
  };

  const commitAsrModel = async () => {
    const next = asrModel.trim();
    if (!feishu) return;
    if (next === (feishu.asrModel ?? '').trim()) return;
    await saveChannel({ asrModel: next });
  };

  const commitAsrApiKey = async () => {
    const next = asrApiKey.trim();
    if (!next || !feishu) return;
    if (await saveChannel({ asrApiKey: next })) {
      setAsrApiKey('');
    }
  };

  const handleCopy = async (text: string, label: string) => {
    if (onCopyText) {
      onCopyText(text, label);
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      /* clipboard unavailable: silently ignore */
    }
  };

  const handleRegenerate = async () => {
    setRegenerating(true);
    try {
      await onRegeneratePairingCode();
    } finally {
      setRegenerating(false);
    }
  };

  const handleUnbind = async (openId: string) => {
    setUnbinding(openId);
    try {
      await onUnbindOpenId(openId);
    } finally {
      setUnbinding(null);
    }
  };

  const badge = connectionBadge(feishu?.state ?? (feishu?.enabled ? 'disconnected' : 'disabled'));
  const secretPlaceholder =
    feishu?.hasAppSecret && !appSecret
      ? t('已保存密钥，留空则保持不变')
      : t('输入 App Secret');
  const expiry = formatExpiry(feishu?.pairingCodeExpiresAt ?? null);
  const asrKeyPlaceholder = feishu?.hasAsrApiKey
    ? t('已配置，留空保持不变')
    : t('输入 API Key');

  return (
    <div className="channels-view">
      {/* ---------- 1. Channel overview card ---------- */}
      <section className="ch-card">
        <div className="ch-overview">
          <div className="ch-overview-text">
            <div className="ch-overview-title-row">
              <span className="ch-overview-title">{t('飞书机器人（长连接）')}</span>
              <span className={`ch-state ch-state-${badge.cls}`}>
                <span className="ch-state-dot" />
                {badge.label}
              </span>
            </div>
            <p className="ch-overview-sub">
              {t('免公网 IP，手机飞书直连鹈鹕助理与各项目 Commander')}
            </p>
          </div>
          <div className="ch-overview-actions">
            <label
              className="switch"
              title={feishu?.enabled ? t('已启用') : t('已停用')}
            >
              <input
                type="checkbox"
                checked={feishu?.enabled ?? false}
                disabled={!feishu || busy || loading}
                onChange={(e) => void handleToggleEnabled(e.target.checked)}
              />
              <span className="slider" />
            </label>
            <button
              type="button"
              className="btn btn-sm"
              disabled={loading}
              onClick={() => void onRefresh()}
            >
              {loading ? t('刷新中') : t('刷新状态')}
            </button>
          </div>
        </div>

        {feishu?.state === 'error' && feishu.lastError && (
          <div className="ch-error-bar" title={feishu.lastError}>
            {feishu.lastError}
          </div>
        )}
      </section>

      {/* ---------- 2. Credentials & push config ---------- */}
      <section className="ch-card">
        <div className="ch-form">
          <div className="ch-field">
            <label className="ch-field-label" htmlFor="ch-feishu-app-id">
              {t('App ID')}
            </label>
            <input
              id="ch-feishu-app-id"
              className="ch-input mono"
              type="text"
              value={appId}
              placeholder="cli_xxxxxxxxxxxxxxxx"
              spellCheck={false}
              autoComplete="off"
              disabled={busy}
              onChange={(e) => setAppId(e.target.value)}
              onBlur={() => void commitAppId()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  e.currentTarget.blur();
                }
              }}
            />
            {appIdError && <div className="ch-error-bar">{appIdError}</div>}
          </div>

          <div className="ch-field">
            <label className="ch-field-label" htmlFor="ch-feishu-app-secret">
              {t('App Secret')}
            </label>
            <div className="ch-secret-row">
              <input
                id="ch-feishu-app-secret"
                className="ch-input mono"
                type={showSecret ? 'text' : 'password'}
                value={appSecret}
                placeholder={secretPlaceholder}
                autoComplete="new-password"
                disabled={busy}
                onChange={(e) => setAppSecret(e.target.value)}
                onBlur={() => void commitAppSecret()}
              />
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={() => setShowSecret((v) => !v)}
              >
                {showSecret ? t('隐藏') : t('显示')}
              </button>
            </div>
          </div>

          <div className="ch-toggle-row">
            <div className="ch-toggle-text">
              <span className="ch-toggle-title">{t('将 Operator 异常巡视预警主动推送到飞书')}</span>
            </div>
            <label className="switch" title={notify ? t('已开启') : t('已关闭')}>
              <input
                type="checkbox"
                checked={notify}
                disabled={busy}
                onChange={(e) => void handleToggleNotify(e.target.checked)}
              />
              <span className="slider" />
            </label>
          </div>

          <div className="ch-form-foot">
            {saveStatus && (
              <span className="ch-pairing-note" title={saveStatus.message}>
                {saveStatus.message}
              </span>
            )}
          </div>
        </div>
      </section>

      {/* ---------- 3. Voice transcription (ASR) ---------- */}
      <section className="ch-card">
        <div className="ch-sec-title">{t('语音转文字（ASR）')}</div>
        <div
          className="ch-asr-seg"
          role="radiogroup"
          aria-label={t('语音转文字（ASR）')}
        >
          {(
            [
              { value: 'feishu', label: '飞书自带识别（推荐）' },
              { value: 'openai', label: '外部 OpenAI 兼容 ASR' },
              { value: 'off', label: '关闭语音识别' },
            ] as Array<{ value: FeishuAsrProvider; label: string }>
          ).map((opt) => (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={asrProvider === opt.value}
              className={`ch-asr-seg-btn${asrProvider === opt.value ? ' active' : ''}`}
              disabled={!feishu || busy}
              onClick={() => void handleSelectAsrProvider(opt.value)}
            >
              {t(opt.label)}
            </button>
          ))}
        </div>

        {asrProvider === 'feishu' && (
          <div className="ch-asr-hint">
            {t(
              '复用当前飞书应用，无需额外 Key，支持 60 秒以内语音（需开通 speech_to_text:speech 权限）',
            )}
          </div>
        )}

        {asrProvider === 'openai' && (
          <>
            <div className="ch-asr-grid">
              <div className="ch-field">
                <label className="ch-field-label" htmlFor="ch-feishu-asr-base-url">
                  {t('接口 Base URL')}
                </label>
                <input
                  id="ch-feishu-asr-base-url"
                  className="ch-input"
                  type="text"
                  value={asrBaseUrl}
                  placeholder="https://api.siliconflow.cn/v1"
                  spellCheck={false}
                  autoComplete="off"
                  disabled={busy}
                  onChange={(e) => setAsrBaseUrl(e.target.value)}
                  onBlur={() => void commitAsrBaseUrl()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      e.currentTarget.blur();
                    }
                  }}
                />
              </div>
              <div className="ch-field">
                <label className="ch-field-label" htmlFor="ch-feishu-asr-api-key">
                  {t('API Key')}
                </label>
                <input
                  id="ch-feishu-asr-api-key"
                  className="ch-input"
                  type="password"
                  value={asrApiKey}
                  placeholder={asrKeyPlaceholder}
                  autoComplete="new-password"
                  disabled={busy}
                  onChange={(e) => setAsrApiKey(e.target.value)}
                  onBlur={() => void commitAsrApiKey()}
                />
              </div>
              <div className="ch-field">
                <label className="ch-field-label" htmlFor="ch-feishu-asr-model">
                  {t('模型名')}
                </label>
                <input
                  id="ch-feishu-asr-model"
                  className="ch-input"
                  type="text"
                  value={asrModel}
                  placeholder={t('FunAudioLLM/SenseVoiceSmall 或 whisper-1')}
                  spellCheck={false}
                  autoComplete="off"
                  disabled={busy}
                  onChange={(e) => setAsrModel(e.target.value)}
                  onBlur={() => void commitAsrModel()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      e.currentTarget.blur();
                    }
                  }}
                />
              </div>
            </div>
            <div className="ch-asr-hint">
              {t('收到飞书语音后调用上述 OpenAI 兼容转写接口（/v1/audio/transcriptions）')}
            </div>
          </>
        )}

        {asrProvider === 'off' && (
          <div className="ch-asr-hint">{t('收到飞书语音时回复提示，不执行转写')}</div>
        )}
      </section>

      {/* ---------- 4. Security whitelist & pairing ---------- */}
      <section className="ch-card">
        <div className="ch-sec-title">{t('安全白名单与配对绑定')}</div>

        <div className="ch-openids">
          {(feishu?.allowedOpenIds.length ?? 0) > 0 ? (
            feishu!.allowedOpenIds.map((openId) => (
              <div className="ch-openid-row" key={openId}>
                <span className="ch-openid mono" title={openId}>
                  {openId}
                </span>
                <button
                  type="button"
                  className="btn btn-mini"
                  disabled={unbinding === openId}
                  onClick={() => void handleUnbind(openId)}
                >
                  {unbinding === openId ? t('解绑中…') : t('解绑')}
                </button>
              </div>
            ))
          ) : (
            <div className="ch-openid-empty">{t('暂未绑定主人 open_id')}</div>
          )}
        </div>

        <div className="ch-pairing">
          <span className="ch-pairing-code mono" title={`/bind ${feishu?.pairingCode ?? ''}`}>
            {feishu?.pairingCode ? `/bind ${feishu.pairingCode}` : t('暂无配对码')}
          </span>
          {feishu?.pairingCode && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy}
              onClick={() => void handleCopy(`/bind ${feishu.pairingCode}`, t('已复制配对码'))}
            >
              {t('一键复制')}
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm"
            disabled={regenerating || busy}
            onClick={() => void handleRegenerate()}
          >
            {regenerating ? t('生成中…') : t('生成新配对码')}
          </button>
        </div>
        <div className="ch-pairing-note">
          {expiry
            ? t('配对码用于在飞书发送 /bind 完成主人绑定，有效期至 {time}', { time: expiry })
            : t('配对码用于在飞书发送 /bind 完成主人绑定')}
        </div>

        <div className="ch-guide">
          <div className="ch-guide-head">
            <button
              type="button"
              className={`ch-guide-toggle${guideOpen ? ' open' : ''}`}
              aria-expanded={guideOpen}
              onClick={() => setGuideOpen((v) => !v)}
            >
              {t('配置引导与所需权限')}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() =>
                void handleCopy(FEISHU_IMPORT_SCOPES_JSON, t('已复制批量权限 JSON'))
              }
            >
              {t('一键复制批量导入权限')}
            </button>
          </div>
          {guideOpen && (
            <ol className="ch-guide-list">
              <li>
                {t(
                  '所需权限：im:message、im:message:readonly、im:message:send_as_bot、im:message:update、im:message:reactions:write_only、im:resource、cardkit:card:write、speech_to_text:speech；在飞书开发者后台「权限管理」中点击上方「一键复制批量导入权限」粘贴 JSON 批量导入',
                )}
              </li>
              <li>
                {t(
                  '「事件与回调」→「事件订阅」选择使用长连接接收事件并添加 im.message.receive_v1；「回调配置」选择长连接并添加 card.action.trigger',
                )}
              </li>
              <li>
                {t(
                  '填入 App ID 与 App Secret 并开启上方开关，等待状态变为「已连接」；权限与事件变更后需「创建版本并发布」',
                )}
              </li>
              <li>
                {t(
                  '在飞书里给机器人发送 /bind 配对码 完成主人绑定，即可直接发消息/截图/语音给鹈鹕助理（支持 /status、/stop、/p 项目名）',
                )}
              </li>
            </ol>
          )}
        </div>
      </section>
    </div>
  );
}
