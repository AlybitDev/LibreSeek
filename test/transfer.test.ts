import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { AddressInfo } from 'node:net';
import { cleanup, PeerConnection } from 'node-datachannel';
import WebSocket, { WebSocketServer } from 'ws';
import { connect, download, loadKey, search, share } from '../src/peer.ts';
import { answerPayload, joinPayload, publicKeyString, signData } from '../src/protocol.ts';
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
  assert.deepEqual(Object.keys(results[0]).sort(), ['author', 'file', 'hash', 'key', 'routes', 'size', 'title']);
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

// An author who answers every request with whatever it likes.
async function fakeAuthor(server: string, reply: (send: (value: unknown) => void) => void, key?: string) {
  const privateKey = await loadKey(join(root, 'fake'));
  const socket = new WebSocket(server);
  const connections: PeerConnection[] = [];
  const joined = new Promise<string>((resolve) => {
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'hello') {
        socket.send(JSON.stringify({
          type: 'join', name: 'Fake', key: key ?? publicKeyString(privateKey),
          signature: signData(privateKey, joinPayload(message.nonce, 'Fake')),
        }));
      }
      if (message.type === 'joined' || message.type === 'error') resolve(message.type);
      if (message.type !== 'offer') return;
      const pc = new PeerConnection('fake', { iceServers: [] });
      connections.push(pc);
      pc.onDataChannel((channel) => channel.onMessage(() => reply((value) => {
        if (channel.isOpen()) channel.sendMessage(JSON.stringify(value));
      })));
      pc.onGatheringStateChange((state) => {
        if (state !== 'complete') return;
        const sdp = pc.localDescription()!.sdp;
        socket.send(JSON.stringify({
          type: 'answer', to: message.from, sdp, signature: signData(privateKey, answerPayload(message.sdp, sdp)),
        }));
      });
      pc.setRemoteDescription(message.sdp, 'offer' as never);
    });
  });
  return {
    joined,
    stop() {
      for (const pc of connections) pc.close();
      socket.terminate();
    },
  };
}

test('one hostile author cannot break or hold up a search', async () => {
  const junk = await fakeAuthor(url, (send) => send({
    type: 'results', books: [null, { title: 'Bad', file: 'bad.epub', size: 1, hash: { toString: null } }],
  }));
  await junk.joined;
  assert.equal((await search(urls, '')).length, 1);
  junk.stop();

  let chatter: NodeJS.Timeout | undefined;
  const noisy = await fakeAuthor(url, (send) => { chatter = setInterval(() => send({ type: 'done' }), 50); });
  await noisy.joined;
  assert.equal((await search(urls, '', 1000)).length, 1);
  clearInterval(chatter);
  noisy.stop();
});

test('the start server refuses a padded key', async () => {
  const padded = publicKeyString(await loadKey(join(root, 'fake'))) + ' '.repeat(1000);
  const author = await fakeAuthor(url, () => {}, padded);
  assert.equal(await author.joined, 'error');
  author.stop();
});

test('a book past the first 100 can be found by its hash', async () => {
  const folder = join(root, 'many');
  await mkdir(folder);
  for (let i = 0; i <= 100; i++) await writeFile(join(folder, `book${String(i).padStart(3, '0')}.txt`), `book ${i}`);
  const own = await startServer(0);
  const address = [`ws://localhost:${(own.address() as AddressInfo).port}`];
  const many = await share(address, folder, 'Many', await loadKey(join(root, 'many-key')), () => {});
  for (const book of many.books) {
    const found = await search(address, book.hash.slice(0, 12));
    assert.equal(found[0]?.hash, book.hash);
    if (book !== many.books[0]) break;
  }
  const last = many.books.at(-1)!;
  assert.equal((await search(address, last.hash.slice(0, 12)))[0].title, last.title);
  many.stop();
  own.stop();
});

test('a transfer survives the start server going away, and a swapped link is not sent', async () => {
  const folder = join(root, 'swap');
  await mkdir(folder);
  await writeFile(join(folder, 'book.txt'), content);
  await writeFile(join(root, 'private'), content);
  const own = await startServer(0);
  const address = [`ws://localhost:${(own.address() as AddressInfo).port}`];
  let onSend = () => {};
  const lines: string[] = [];
  const author = await share(address, folder, 'Swap', await loadKey(join(root, 'swap-key')),
    (line) => { lines.push(line); onSend(); });
  const [result] = await search(address, '');

  await rename(join(folder, 'book.txt'), join(folder, 'old'));
  await symlink(join(root, 'private'), join(folder, 'book.txt'));
  await assert.rejects(download(result, join(root, 'swapped')), /could not send/);
  assert.ok(lines.some((line) => line.startsWith('Upload failed')));

  await rm(join(folder, 'book.txt'));
  await rename(join(folder, 'old'), join(folder, 'book.txt'));
  onSend = () => own.stop();
  assert.ok(content.equals(await readFile(await download(result, join(root, 'survived')))));
  author.stop();
});

test('a full start server turns newcomers away', async () => {
  const small = await startServer(0, 1);
  const address = `ws://localhost:${(small.address() as AddressInfo).port}`;
  const first = await connect(address);
  await assert.rejects(connect(address), /closed/);
  first.close();
  small.stop();
});

test('a cancelled download leaves nothing behind', async () => {
  await writeFile(join(root, 'My_First_Novel.epub'), content);
  const [result] = await search(urls, '');
  const out = join(root, 'cancelled');
  const controller = new AbortController();
  const running = download(result, out, 30_000, controller.signal);
  setTimeout(() => controller.abort(), 5);
  await assert.rejects(running, /cancelled/);
  assert.deepEqual(await readdir(out), []);
});
