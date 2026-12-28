import { readFile, rename, writeFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { app, BrowserWindow, ipcMain } from 'electron';
import { startServer, type StartServer } from '../../src/server.ts';

let server: StartServer | undefined;
let port = 8787;
let starting: Promise<void> | undefined;
let window: BrowserWindow | undefined;

const settingsPath = () => join(app.getPath('userData'), 'settings.json');

const state = () => ({
  running: Boolean(server),
  port,
  connected: server?.clients.size ?? 0,
  authors: server?.authors() ?? 0,
  addresses: server
    ? Object.values(networkInterfaces())
        .flatMap((list) => list ?? [])
        .filter((a) => a.family === 'IPv4' && !a.internal)
        .map((a) => `ws://${a.address}:${port}`)
    : [],
});

ipcMain.handle('state', state);

async function start(wanted: number) {
  server = await startServer(wanted);
  port = wanted;
  // Failing to remember the port must not report a running server as failed.
  try {
    await writeFile(`${settingsPath()}.tmp`, JSON.stringify({ port }));
    await rename(`${settingsPath()}.tmp`, settingsPath());
  } catch (error) {
    console.error(error);
  }
}

ipcMain.handle('start', async (_event, wanted: number) => {
  if (!Number.isInteger(wanted) || wanted < 1 || wanted > 65535) throw new Error('Choose a port from 1 to 65535.');
  // A second request while starting must not open a second server.
  if (!server) await (starting ??= start(wanted).finally(() => (starting = undefined)));
  return state();
});

ipcMain.handle('stop', () => {
  server?.stop();
  server = undefined;
  return state();
});

if (!app.requestSingleInstanceLock()) app.exit();
app.on('second-instance', () => {
  if (window?.isMinimized()) window.restore();
  window?.focus();
});

app.whenReady().then(async () => {
  // A damaged settings file must not stop the app from opening.
  try {
    const stored = JSON.parse(await readFile(settingsPath(), 'utf8')).port;
    if (Number.isInteger(stored) && stored > 0 && stored < 65536) port = stored;
  } catch {}
  window = new BrowserWindow({
    width: 520,
    height: 520,
    webPreferences: { preload: join(__dirname, 'preload.cjs') },
  });
  window.removeMenu();
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  await window.loadFile(join(__dirname, 'index.html'));
});

app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => server?.stop());
