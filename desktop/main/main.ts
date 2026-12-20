import { app, BrowserWindow, dialog, ipcMain, session } from 'electron';
import type { MediaAccessPermissionRequest } from 'electron';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { saveConversationForSender } from './conversation-export';
import { BUDDY_ORIGIN, isTrustedAudioPermission, isTrustedClipboardWritePermission, isTrustedNavigation } from './permission-policy';

// Microphone and clipboard access are granted only when both Electron
// permission paths agree: the synchronous check and asynchronous request.
function applyPermissionPolicy(): void {
  const buddySession = session.defaultSession;

  buddySession.setPermissionRequestHandler((_contents, permission, callback, details) => {
    const mediaTypes = (details as MediaAccessPermissionRequest).mediaTypes ?? [];
    const attempt = {
      permission,
      origin: details.requestingUrl,
      isMainFrame: details.isMainFrame,
      mediaTypes,
    };
    callback(isTrustedAudioPermission(attempt) || isTrustedClipboardWritePermission(attempt));
  });

  buddySession.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) => {
    const attempt = {
      permission,
      origin: details.requestingUrl ?? requestingOrigin,
      isMainFrame: details.isMainFrame,
      // A missing media type means the frame did not disclose video; an explicit
      // `video` or `unknown` type is denied by the policy.
      mediaTypes: [details.mediaType ?? 'audio'],
    };
    return isTrustedAudioPermission(attempt) || isTrustedClipboardWritePermission(attempt);
  });
}

function hardenWindow(win: BrowserWindow): void {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  const blockUntrustedNavigation = (event: Electron.Event, url: string) => {
    if (!isTrustedNavigation(url)) event.preventDefault();
  };
  win.webContents.on('will-navigate', blockUntrustedNavigation);
  win.webContents.on('will-redirect', blockUntrustedNavigation);
}

function createWindow(): void {
  const win = new BrowserWindow({
    width: 960,
    height: 720,
    minWidth: 480,
    minHeight: 420,
    title: 'Buddy',
    backgroundColor: '#f6f4ef',
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      preload: join(__dirname, 'preload.js'),
    },
  });

  hardenWindow(win);
  win.once('ready-to-show', () => win.show());
  void win.loadURL(`${BUDDY_ORIGIN}/`);
}

app.whenReady().then(() => {
  applyPermissionPolicy();
  ipcMain.handle('conversation:export', async (event, payload: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) throw new Error('Unknown conversation export window');
    return saveConversationForSender({
      url: event.sender.getURL(),
      isMainFrame: event.senderFrame === win.webContents.mainFrame,
    }, payload, {
      defaultPath: join(app.getPath('documents'), 'buddy-conversation.md'),
      showSaveDialog: (options) => dialog.showSaveDialog(win, options),
      writeFile: (path, data, encoding) => writeFile(path, data, encoding),
    });
  });
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
