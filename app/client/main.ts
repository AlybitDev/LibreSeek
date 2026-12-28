import { readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import { cleanup } from 'node-datachannel';
import { download, loadKey, search, share } from '../../src/peer.ts';
import { clean, fingerprint, publicKeyString, type Result } from '../../src/protocol.ts';

interface Settings {
  servers: string[];
  name: string;
  share: string;
  download: string;
}

let window: BrowserWindow;
let session: Awaited<ReturnType<typeof share>> | undefined;
let settings: Settings;
let found = new Map<string, Result>();

const settingsPath = () => join(app.getPath('userData'), 'settings.json');
const save = () => writeFile(settingsPath(), JSON.stringify(settings, null, 2));
const send = (channel: string, value: unknown) => {
  if (!window.isDestroyed()) window.webContents.send(channel, value);
};

function useServers(servers: string[]) {
  if (!servers.length || !servers.every((url) => /^wss?:\/\/\S+$/.test(url))) {
    throw new Error('Start server addresses look like ws://host:8787');
  }
  settings.servers = servers;
  return save();
}

ipcMain.handle('settings', () => settings);

// Folders are only ever picked by the person, in the system dialog.
ipcMain.handle('chooseFolder', async (_event, kind: 'share' | 'download') => {
  const picked = await dialog.showOpenDialog(window, { properties: ['openDirectory', 'createDirectory'] });
  if (picked.canceled) return null;
  settings[kind === 'share' ? 'share' : 'download'] = picked.filePaths[0];
  await save();
  return picked.filePaths[0];
});

ipcMain.handle('share', async (_event, servers: string[], name: string) => {
  await useServers(servers);
  if (!name) throw new Error('Enter a pen name first.');
  if (!settings.share) throw new Error('Choose a book folder first.');
  settings.name = name;
  await save();
  const key = await loadKey(process.env.LIBRESEEK_HOME ?? join(homedir(), '.libreseek'));
  session?.stop();
  session = await share(servers, settings.share, name, key, (line) => send('log', line), (status) => send('status', status));
  send('status', session.status());
  return { books: session.books.map((book) => clean(book.title)), fingerprint: fingerprint(publicKeyString(key)) };
});

ipcMain.handle('stopSharing', () => {
  session?.stop();
  session = undefined;
});

ipcMain.handle('search', async (_event, servers: string[], query: string) => {
  await useServers(servers);
  const results = await search(servers, query);
  found = new Map(results.map((result, i) => [String(i), result]));
  return results.map((r, i) => ({
    id: String(i), title: clean(r.title), author: clean(r.author), size: r.size, fingerprint: fingerprint(r.key),
  }));
});

ipcMain.handle('download', (_event, id: string) => {
  const result = found.get(id);
  if (!result) throw new Error('Search again, that result is out of date.');
  return download(result, settings.download);
});

app.whenReady().then(async () => {
  settings = {
    servers: ['ws://localhost:8787'],
    name: '',
    share: '',
    download: join(app.getPath('downloads'), 'LibreSeek'),
    ...JSON.parse(await readFile(settingsPath(), 'utf8').catch(() => '{}')),
  };
  window = new BrowserWindow({
    width: 760,
    height: 820,
    webPreferences: { preload: join(__dirname, 'preload.cjs') },
  });
  window.removeMenu();
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  await window.loadFile(join(__dirname, 'index.html'));
});

app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => {
  session?.stop();
  cleanup();
});
