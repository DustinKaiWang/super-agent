import fs from 'node:fs';
import path from 'node:path';

export interface QuickEntryShortcutPrefs {
  enabled: boolean;
  accelerator: string;
}

export interface QuickEntryWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface QuickEntryBoundsOptions {
  width?: number;
  minHeight?: number;
  maxHeight?: number;
}

const MODIFIER_ORDER = [
  'CommandOrControl',
  'Control',
  'Command',
  'Option',
  'Alt',
  'Shift',
  'Super',
] as const;

const MODIFIER_ALIASES: Record<string, string> = {
  ctrl: 'Control',
  control: 'Control',
  cmd: 'Command',
  command: 'Command',
  cmdorctrl: 'CommandOrControl',
  commandorcontrol: 'CommandOrControl',
  opt: 'Option',
  option: 'Option',
  alt: 'Alt',
  shift: 'Shift',
  super: 'Super',
  meta: 'Super',
};

const NAMED_KEY_ALIASES: Record<string, string> = {
  space: 'Space',
  enter: 'Return',
  return: 'Return',
  esc: 'Escape',
  escape: 'Escape',
  tab: 'Tab',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  insert: 'Insert',
  ins: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  pgup: 'PageUp',
  pgdn: 'PageDown',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  arrowup: 'Up',
  arrowdown: 'Down',
  arrowleft: 'Left',
  arrowright: 'Right',
  plus: 'Plus',
  capslock: 'Capslock',
  numlock: 'Numlock',
  scrolllock: 'Scrolllock',
  printscreen: 'Printscreen',
  pause: 'Pause',
  mediaplaypause: 'MediaPlayPause',
  medianexttrack: 'MediaNextTrack',
  mediaprevtrack: 'MediaPrevTrack',
  mediastop: 'MediaStop',
  volumeup: 'VolumeUp',
  volumedown: 'VolumeDown',
  volumemute: 'VolumeMute',
};

const SYMBOL_KEYS = new Set([',', '.', '/', ';', "'", '[', ']', '\\', '-', '=', '`']);

const DEFAULT_QUICK_ENTRY_WIDTH = 640;
const MIN_QUICK_ENTRY_WIDTH = 320;
const DEFAULT_MIN_HEIGHT = 96;
const DEFAULT_MAX_HEIGHT = 560;

export function getDefaultQuickEntryAccelerator(
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === 'darwin' ? 'Option+Space' : 'Control+Shift+Space';
}

function normalizeMainKey(rawPart: string, token: string): string | null {
  const named = NAMED_KEY_ALIASES[token];
  if (named) return named;
  if (/^[a-z]$/.test(token)) return token.toUpperCase();
  if (/^[0-9]$/.test(token)) return token;
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(token)) return token.toUpperCase();
  if (SYMBOL_KEYS.has(rawPart)) return rawPart;
  return null;
}

export function normalizeQuickEntryAccelerator(
  raw: string,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, error: '快捷键不能为空' };
  }

  const parts = raw.split('+');
  if (parts.some((part) => part.trim() === '')) {
    return { ok: false, error: '快捷键格式无效：不允许空的按键段' };
  }

  const modifiers = new Set<string>();
  let mainKey: string | null = null;

  for (const part of parts) {
    const trimmed = part.trim();
    const token = trimmed.toLowerCase();
    const modifier = MODIFIER_ALIASES[token];
    if (modifier) {
      modifiers.add(modifier);
      continue;
    }

    const normalizedKey = normalizeMainKey(trimmed, token);
    if (!normalizedKey) {
      return { ok: false, error: `不支持的按键：${trimmed}` };
    }
    if (mainKey !== null) {
      return { ok: false, error: '快捷键只能包含一个非修饰主键' };
    }
    mainKey = normalizedKey;
  }

  if (modifiers.size === 0) {
    return { ok: false, error: '快捷键必须至少包含一个修饰键（如 Control、Alt、Shift 或 Command）' };
  }
  if (mainKey === null) {
    return { ok: false, error: '快捷键必须包含一个非修饰主键' };
  }

  const ordered = MODIFIER_ORDER.filter((modifier) => modifiers.has(modifier));
  return { ok: true, value: [...ordered, mainKey].join('+') };
}

export function loadQuickEntryPrefs(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): QuickEntryShortcutPrefs {
  const fallback: QuickEntryShortcutPrefs = {
    enabled: true,
    accelerator: getDefaultQuickEntryAccelerator(platform),
  };
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return fallback;
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record.enabled !== 'boolean' || typeof record.accelerator !== 'string') {
      return fallback;
    }
    const normalized = normalizeQuickEntryAccelerator(record.accelerator);
    if (!normalized.ok) {
      return fallback;
    }
    return { enabled: record.enabled, accelerator: normalized.value };
  } catch {
    return fallback;
  }
}

export function saveQuickEntryPrefs(
  filePath: string,
  prefs: QuickEntryShortcutPrefs,
): void {
  const payload = `${JSON.stringify(
    { enabled: prefs.enabled, accelerator: prefs.accelerator },
    null,
    2,
  )}\n`;
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true });

  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
  );
  try {
    fs.writeFileSync(tempPath, payload, 'utf8');
    fs.renameSync(tempPath, filePath);
  } catch {
    try {
      fs.writeFileSync(filePath, payload, 'utf8');
    } finally {
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch {
        // Best-effort cleanup of the temporary file.
      }
    }
  }
}

export function clearQuickEntryPrefs(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Best-effort removal: resetting defaults still re-registers in memory.
  }
}

export function computeQuickEntryBounds(
  workArea: QuickEntryWorkArea,
  requestedHeight: number,
  opts: QuickEntryBoundsOptions = {},
): QuickEntryWorkArea {
  const maxWidth = Math.max(320, workArea.width - 32);
  const desiredWidth = opts.width ?? DEFAULT_QUICK_ENTRY_WIDTH;
  const width = Math.max(320, Math.min(desiredWidth, maxWidth));
  const x = Math.round(workArea.x + (workArea.width - width) / 2);

  const minHeight = opts.minHeight ?? DEFAULT_MIN_HEIGHT;
  const requestedMaxHeight = opts.maxHeight ?? DEFAULT_MAX_HEIGHT;
  const maxHeight = Math.max(
    minHeight,
    Math.min(requestedMaxHeight, Math.max(minHeight, workArea.height - 80)),
  );
  const safeRequestedHeight = Number.isFinite(requestedHeight)
    ? Math.round(requestedHeight)
    : minHeight;
  const height = Math.max(minHeight, Math.min(safeRequestedHeight, maxHeight));

  const desiredY = workArea.y + Math.round(Math.min(workArea.height * 0.18, 160));
  const minY = workArea.y + 16;
  const maxY = workArea.y + workArea.height - height - 24;
  const y = Math.max(minY, Math.min(desiredY, maxY));

  return { x, y, width, height };
}