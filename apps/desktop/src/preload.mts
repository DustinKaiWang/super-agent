import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type {
  DesktopNotifyPayload,
  QuickEntryOpenPelicanPayload,
  QuickEntryRecordedKeyPayload,
  QuickEntryShortcutStatus,
  SuperAgentDesktopApi,
} from './desktop-api.js';

type QuickEntryHandoffPayload = QuickEntryOpenPelicanPayload & { text?: string };

const api: SuperAgentDesktopApi & {
  resetQuickEntryShortcut: () => Promise<QuickEntryShortcutStatus>;
} = {
  isDesktop: true,
  platform: process.platform,
  pickDirectory: (defaultPath?: string) =>
    ipcRenderer.invoke('desktop:pick-directory', defaultPath),
  openExternal: (url: string) => ipcRenderer.invoke('desktop:open-external', url),
  revealInFolder: (filePath: string) => ipcRenderer.invoke('desktop:reveal-in-folder', filePath),
  notify: (payload: DesktopNotifyPayload) => ipcRenderer.send('desktop:notify', payload),
  setTheme: (theme: 'dark' | 'light') => ipcRenderer.send('desktop:set-theme', theme),
  getServerUrl: () => ipcRenderer.invoke('desktop:get-server-url'),
  restartBackend: () => ipcRenderer.invoke('desktop:restart-backend'),
  getQuickEntryShortcut: (): Promise<QuickEntryShortcutStatus> =>
    ipcRenderer.invoke('desktop:quick-entry:get-shortcut'),
  setQuickEntryShortcut: (patch: { enabled?: boolean; accelerator?: string }) =>
    ipcRenderer.invoke('desktop:quick-entry:set-shortcut', patch),
  setQuickEntryShortcutSuspended: (suspended: boolean): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('desktop:quick-entry:set-shortcut-suspended', suspended),
  onQuickEntryRecordKey: (
    listener: (payload: QuickEntryRecordedKeyPayload) => void,
  ) => {
    const wrapped = (
      _event: IpcRendererEvent,
      payload: QuickEntryRecordedKeyPayload,
    ) => {
      listener(payload);
    };
    ipcRenderer.on('desktop:quick-entry:record-key', wrapped);
    return () => {
      ipcRenderer.removeListener('desktop:quick-entry:record-key', wrapped);
    };
  },
  resetQuickEntryShortcut: (): Promise<QuickEntryShortcutStatus> =>
    ipcRenderer.invoke('desktop:quick-entry:reset-shortcut'),
  toggleQuickEntry: () => ipcRenderer.invoke('desktop:quick-entry:toggle'),
  hideQuickEntry: () => ipcRenderer.send('desktop:quick-entry:hide'),
  resizeQuickEntry: (height: number) =>
    ipcRenderer.send('desktop:quick-entry:resize', height),
  openPelicanInMain: (payload?: QuickEntryHandoffPayload) =>
    ipcRenderer.invoke('desktop:quick-entry:open-in-main', payload ?? {}),
  onQuickEntryShow: (listener: () => void) => {
    const wrapped = () => listener();
    ipcRenderer.on('desktop:quick-entry:shown', wrapped);
    return () => {
      ipcRenderer.removeListener('desktop:quick-entry:shown', wrapped);
    };
  },
  onOpenPelicanFromQuickEntry: (
    listener: (payload: QuickEntryHandoffPayload) => void,
  ) => {
    const wrapped = (_event: IpcRendererEvent, payload?: QuickEntryHandoffPayload) => {
      listener(payload ?? {});
    };
    ipcRenderer.on('desktop:open-pelican', wrapped);
    return () => {
      ipcRenderer.removeListener('desktop:open-pelican', wrapped);
    };
  },
};

contextBridge.exposeInMainWorld('superAgentDesktop', api);
