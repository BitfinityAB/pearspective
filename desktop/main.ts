import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, Menu, shell, type Tray } from 'electron';
import { ConfigError } from '../server/config';
import { startServer, type RunningServer } from '../server/start';
import { linkAction } from './links';
import { portableShortcut } from './shortcut';
import { createTray } from './tray';

const APP_ID = 'com.github.bitfinityab.pearspective';
const PORT = 4101;

let window: BrowserWindow | null = null;
// Held so the icon is not garbage collected away.
let tray: Tray | null = null;
let quitting = false;

function showWindow() {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function openWindow(url: string, onHidden: () => void) {
  const origin = new URL(url).origin;
  const preload = join(dirname(fileURLToPath(import.meta.url)), 'preload.cjs');
  window = new BrowserWindow({ width: 1400, height: 900, show: false, webPreferences: { preload } });
  window.once('ready-to-show', () => window?.show());
  window.on('closed', () => (window = null));
  window.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    window?.hide();
    onHidden();
  });
  window.on('session-end', () => (quitting = true));
  const handle = (target: string) => {
    const action = linkAction(target, origin);
    if (action === 'external') void shell.openExternal(target);
    return action;
  };
  window.webContents.setWindowOpenHandler(({ url: target }) => {
    handle(target);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, target) => {
    if (handle(target) !== 'stay') event.preventDefault();
  });
  void window.loadURL(url);
}

async function setupAgain(server: RunningServer) {
  await server.runSetup();
  await window?.loadURL(server.url);
  showWindow();
}

/** Says once that closing left the app running. */
async function hintOnce(dataDir: string) {
  const marker = join(dataDir, 'tray-hint');
  if (existsSync(marker)) return;
  tray?.displayBalloon?.({ title: 'Pearspective', content: 'Pearspective is still running in the tray.' });
  await writeFile(marker, '').catch((error) => console.error('Saving the tray hint marker failed:', error));
}

async function reportStartError(error: unknown, dataDir: string) {
  if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
    dialog.showErrorBox('Pearspective', `Port ${PORT} is in use by another program.`);
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof ConfigError) {
    const { response } = await dialog.showMessageBox({ type: 'error', title: 'Pearspective', message, buttons: ['Open data folder', 'Quit'], cancelId: 1 });
    if (response === 0) await shell.openPath(dataDir);
    else app.quit();
    return;
  }
  dialog.showErrorBox('Pearspective', message);
}

function writeStartMenuShortcut() {
  const shortcut = portableShortcut({ appData: app.getPath('appData'), exe: process.env.PORTABLE_EXECUTABLE_FILE, appId: APP_ID, clsid: app.toastActivatorCLSID });
  if (shortcut && !shell.writeShortcutLink(shortcut.path, existsSync(shortcut.path) ? 'replace' : 'create', shortcut.options)) {
    console.error('Writing the Start menu shortcut failed; notifications may not work.');
  }
}

async function start() {
  const dataDir = join(app.getPath('appData'), 'Pearspective');
  const root = app.isPackaged ? process.resourcesPath : app.getAppPath();
  Menu.setApplicationMenu(null);
  writeStartMenuShortcut();
  // Each notification makes Electron repoint the shortcut at the temporary copy, which is gone after quitting.
  app.on('quit', writeStartMenuShortcut);
  try {
    await mkdir(dataDir, { recursive: true });
    const server = await startServer({
      configPath: join(dataDir, 'config.json'),
      distDir: join(root, 'dist'),
      themesRoot: root,
      port: PORT,
      setup: 'if-missing',
      onError: (error) => void reportStartError(error, dataDir),
    });
    app.on('will-quit', () => void server.close());
    const trayImage = app.isPackaged ? join(root, 'tray.png') : join(root, 'web/public/favicon-32x32.png');
    tray = createTray(trayImage, {
      open: showWindow,
      setupAgain: () => void setupAgain(server).catch((error) => dialog.showErrorBox('Pearspective', String(error))),
      openData: () => void shell.openPath(dataDir),
      quit: () => app.quit(),
    });
    openWindow(server.url, () => void hintOnce(dataDir));
  } catch (error) {
    await reportStartError(error, dataDir);
    app.quit();
  }
}

app.setName('Pearspective');
app.setAppUserModelId(APP_ID);
if (app.requestSingleInstanceLock()) {
  app.on('second-instance', showWindow);
  app.on('before-quit', () => (quitting = true));
  app.on('window-all-closed', () => app.quit());
  ipcMain.on('pearspective:show', showWindow);
  // Not awaited at the top level: an ES module main would deadlock before "ready".
  void app.whenReady().then(start);
} else {
  app.quit();
}
