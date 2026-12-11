import { contextBridge, ipcRenderer } from 'electron';
import type { DesktopNotifyPayload, SuperAgentDesktopApi } from './desktop-api.js';

const api: SuperAgentDesktopApi = {
  isDesktop: true,
  platform: process.platform,
  pickDirectory: (defaultPath?: string) =>
    ipcRenderer.invoke('desktop:pick-directory', defaultPath),
  openExternal: (url: string) => ipcRenderer.invoke('desktop:open-external', url),
  revealInFolder: (filePath: string) => ipcRenderer.invoke('desktop:reveal-in-folder', filePath),
  notify: (payload: DesktopNotifyPayload) => ipcRenderer.send('desktop:notify', payload),
  setTheme: (theme: 'dark' | 'light') => ipcRenderer.send('desktop:set-theme', theme),
  getServerUrl: () => ipcRenderer.invoke('desktop:get-server-url'),
};

contextBridge.exposeInMainWorld('superAgentDesktop', api);
