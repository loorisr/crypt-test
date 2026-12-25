import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { DesktopApi } from '../src/ui/desktop.ts';

const call = (channel: string) => (...args: unknown[]) => ipcRenderer.invoke(channel, ...args);

const api: DesktopApi = {
  pickVault: call('vault:pick'),
  pickNewVault: call('vault:pickNew'),
  // Only a real file dropped by the user has a path; the page cannot make one up.
  dropped: (file) => ipcRenderer.invoke('vault:dropped', webUtils.getPathForFile(file)),
  launched: call('vault:launched'),
  onLaunched: (callback) => void ipcRenderer.on('launched', () => callback()),
  close: call('vault:close'),
  reopen: call('vault:reopen'),
  ops: call('vault:op'),
  pickExport: call('export:pick'),
  pickExportFolder: call('export:pickFolder'),
  exportInto: call('export:into'),
  exportWrite: call('export:write'),
  exportEnd: call('export:end'),
  onLock: (callback) => void ipcRenderer.on('lock', () => callback()),
};

contextBridge.exposeInMainWorld('coffre', api);
