import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { app, BrowserWindow, dialog, Menu, shell } from 'electron';
import { ConfigError } from '../server/config';
import { startServer } from '../server/start';
import { linkAction } from './links';

const APP_ID = 'com.github.bitfinityab.pearspective';
const PORT = 4101;

let window: BrowserWindow | null = null;

function showWindow() {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function openWindow(url: string) {
  const origin = new URL(url).origin;
  window = new BrowserWindow({ width: 1400, height: 900, show: false });
  window.once('ready-to-show', () => window?.show());
  window.on('closed', () => (window = null));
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

async function reportStartError(error: unknown, dataDir: string) {
  if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
    dialog.showErrorBox('Pearspective', `Port ${PORT} is in use by another program.`);
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof ConfigError) {
    const { response } = await dialog.showMessageBox({ type: 'error', title: 'Pearspective', message, buttons: ['Open data folder', 'Quit'], cancelId: 1 });
    if (response === 0) await shell.openPath(dataDir);
    return;
  }
  dialog.showErrorBox('Pearspective', message);
}

async function start() {
  const dataDir = join(app.getPath('appData'), 'Pearspective');
  const root = app.isPackaged ? process.resourcesPath : app.getAppPath();
  Menu.setApplicationMenu(null);
  try {
    await mkdir(dataDir, { recursive: true });
    const server = await startServer({
      configPath: join(dataDir, 'config.json'),
      distDir: join(root, 'dist'),
      themesRoot: root,
      port: PORT,
    });
    app.on('will-quit', () => void server.close());
    openWindow(server.url);
  } catch (error) {
    await reportStartError(error, dataDir);
    app.quit();
  }
}

app.setName('Pearspective');
app.setAppUserModelId(APP_ID);
if (app.requestSingleInstanceLock()) {
  app.on('second-instance', showWindow);
  app.on('window-all-closed', () => app.quit());
  // Not awaited at the top level: an ES module main would deadlock before "ready".
  void app.whenReady().then(start);
} else {
  app.quit();
}
