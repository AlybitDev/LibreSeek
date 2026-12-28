import { readFile, writeFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { app, BrowserWindow, ipcMain } from 'electron';
import { startServer, type StartServer } from '../../src/server.ts';

let server: StartServer | undefined;
let port = 8787;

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

ipcMain.handle('start', async (_event, wanted: number) => {
  if (!Number.isInteger(wanted) || wanted < 1 || wanted > 65535) throw new Error('Choose a port from 1 to 65535.');
  if (!server) {
    server = await startServer(wanted);
    port = wanted;
    await writeFile(settingsPath(), JSON.stringify({ port }));
  }
  return state();
});

ipcMain.handle('stop', () => {
  server?.stop();
  server = undefined;
  return state();
});

app.whenReady().then(async () => {
  port = JSON.parse(await readFile(settingsPath(), 'utf8').catch(() => '{}')).port ?? port;
  const window = new BrowserWindow({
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
