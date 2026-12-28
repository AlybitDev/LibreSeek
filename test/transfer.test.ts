import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { AddressInfo } from 'node:net';
import { cleanup } from 'node-datachannel';
import { WebSocketServer } from 'ws';
import { connect, download, loadKey, search, share } from '../src/peer.ts';
import { publicKeyString } from '../src/protocol.ts';
import { startServer } from '../src/server.ts';

process.env.LIBRESEEK_STUN = ''; // local test, no outside requests

let root: string, url: string, content: Buffer;
let server: Awaited<ReturnType<typeof startServer>>;
let second: typeof server;
let urls: string[];
let session: Awaited<ReturnType<typeof share>>;

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'libreseek-'));
  content = randomBytes(5 * 1024 * 1024);
  await writeFile(join(root, 'My_First_Novel.epub'), content);
  await writeFile(join(root, 'secrets.env'), 'not a book');
  server = await startServer(0);
  url = `ws://localhost:${(server.address() as AddressInfo).port}`;
  second = await startServer(0);
  urls = [url, `ws://localhost:${(second.address() as AddressInfo).port}`];
  session = await share(urls, root, 'Test Author', await loadKey(join(root, 'author')), () => {}, () => {}, 100);
});

after(async () => {
  session.stop();
  server.stop();
  second.stop();
  cleanup();
  await rm(root, { recursive: true, force: true });
});

test('search lists books only', async () => {
  const results = await search(urls, 'first novel');
  assert.equal(results.length, 1);
  assert.equal(results[0].title, 'My First Novel');
  assert.equal((await search(urls, 'secrets')).length, 0);
});

test('an author on two start servers is listed once', async () => {
  const [result, extra] = await search(urls, '');
  assert.equal(extra, undefined);
  assert.equal(result.routes.length, 2);
});

test('keeps working when one start server is down, and rejoins it', async () => {
  const port = (server.address() as AddressInfo).port;
  const [before] = await search(urls, '');
  server.stop();
  assert.equal((await search(urls, '')).length, 1);
  // A result found earlier still downloads through the other server.
  await download(before, join(root, 'failover'));
  server = await startServer(port);
  while (!session.status().every((s) => s.online)) await new Promise((r) => setTimeout(r, 50));
  assert.equal((await search([url], '')).length, 1);
});

test('a download arrives intact and never overwrites', async () => {
  const [result] = await search(urls, '');
  const out = join(root, 'out');
  const path = await download(result, out);
  assert.ok(content.equals(await readFile(path)));
  await assert.rejects(download(result, out), /already exists/);
  assert.deepEqual(await readdir(out), ['My_First_Novel.epub']);
});

test('rejects a reply from a different key', async () => {
  const [result] = await search(urls, '');
  const other = publicKeyString(await loadKey(join(root, 'other')));
  const out = join(root, 'wrong-key');
  await assert.rejects(download({ ...result, key: other }, out), /not signed/);
  assert.deepEqual(await readdir(out), []);
});

test('rejects a file that changed after it was listed', async () => {
  const [result] = await search(urls, '');
  await writeFile(join(root, 'My_First_Novel.epub'), randomBytes(content.length));
  const out = join(root, 'changed');
  await assert.rejects(download(result, out), /did not match/);
  assert.deepEqual(await readdir(out), []);
});

test('gives up on a silent or junk start server', async () => {
  for (const [greeting, expected] of [[undefined, /did not reply/], ['not json', /not a LibreSeek server/]] as const) {
    const bad = new WebSocketServer({ port: 0 });
    bad.on('connection', (socket) => greeting && socket.send(greeting));
    await new Promise((resolve) => bad.once('listening', resolve));
    await assert.rejects(connect(`ws://localhost:${(bad.address() as AddressInfo).port}`, 500), expected);
    bad.close();
  }
});

test('two downloads of one book at once do not corrupt each other', async () => {
  await writeFile(join(root, 'My_First_Novel.epub'), content);
  const [result] = await search(urls, '');
  const paths = await Promise.all(['one', 'two'].map((dir) => download(result, join(root, dir))));
  for (const path of paths) assert.ok(content.equals(await readFile(path)));
  const same = await Promise.allSettled([1, 2].map(() => download(result, join(root, 'same'))));
  assert.deepEqual(same.map((s) => s.status).sort(), ['fulfilled', 'rejected']);
  assert.deepEqual(await readdir(join(root, 'same')), ['My_First_Novel.epub']);
});
