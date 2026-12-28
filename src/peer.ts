// Everything the client does over the network.
import { createHash, generateKeyPairSync, createPrivateKey, randomUUID, type KeyObject } from 'node:crypto';
import { createReadStream, writeFileSync } from 'node:fs';
import { constants, copyFile, mkdir, open, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { PeerConnection, type DataChannel } from 'node-datachannel';
import WebSocket from 'ws';
import {
  CHUNK_SIZE, MAX_BOOKS, MAX_RESULTS, answerPayload, clean, joinPayload, publicKeyString, signData, verifyData,
  type Book, type FromServer, type Peer, type Reply, type Request, type Result, type Route, type ToServer,
} from './protocol.ts';

const EXTENSIONS = new Set(['.epub', '.pdf', '.mobi', '.azw3', '.txt', '.md']);
const stunServers = () => (process.env.LIBRESEEK_STUN ?? 'stun:stun.l.google.com:19302').split(',').filter(Boolean);

export async function loadKey(home: string): Promise<KeyObject> {
  const path = join(home, 'key.pem');
  await mkdir(home, { recursive: true, mode: 0o700 });
  try {
    const pem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
    await writeFile(path, pem, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return createPrivateKey(await readFile(path));
}

async function hashFile(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

// Only regular files directly inside the folder; symlinks are skipped.
export async function scan(folder: string): Promise<(Book & { path: string })[]> {
  const books = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const extension = extname(entry.name).toLowerCase();
    if (!entry.isFile() || entry.name.startsWith('.') || !EXTENSIONS.has(extension)) continue;
    const path = join(folder, entry.name);
    const title = basename(entry.name, extname(entry.name)).replace(/[_]+/g, ' ');
    books.push({ title, file: entry.name, size: (await stat(path)).size, hash: await hashFile(path), path });
  }
  return books.slice(0, MAX_BOOKS);
}

export interface Server {
  nonce: string;
  send(message: ToServer): void;
  onMessage(listener: (message: FromServer) => void): void;
  onClose(listener: () => void): void;
  close(): void;
}

function parse(data: unknown): FromServer | undefined {
  try {
    const message = JSON.parse(String(data));
    return typeof message?.type === 'string' ? message : undefined;
  } catch {
    return undefined;
  }
}

export function connect(url: string, timeout = 8000): Promise<Server> {
  const socket = new WebSocket(url, { handshakeTimeout: timeout, maxPayload: 512 * 1024 });
  return new Promise((resolve, reject) => {
    const fail = (error: Error) => {
      clearTimeout(timer);
      reject(error);
      socket.terminate();
    };
    const timer = setTimeout(() => fail(new Error('the start server did not reply')), timeout);
    socket.on('error', fail);
    socket.once('close', () => fail(new Error('server closed the connection')));
    socket.once('message', (raw) => {
      const hello = parse(raw);
      if (hello?.type !== 'hello') return fail(new Error('not a LibreSeek server'));
      clearTimeout(timer);
      resolve({
        nonce: hello.nonce,
        send: (message) => socket.send(JSON.stringify(message)),
        onMessage: (listener) => socket.on('message', (data) => {
          const message = parse(data);
          if (message) listener(message);
        }),
        onClose: (listener) => socket.on('close', listener),
        close: () => socket.close(),
      });
    });
  });
}

// Waits for every network candidate, so one message carries the whole description.
function describe(pc: PeerConnection, start: () => void): Promise<string> {
  return new Promise((resolve) => {
    pc.onGatheringStateChange((state) => {
      if (state === 'complete') resolve(pc.localDescription()!.sdp);
    });
    start();
  });
}

async function upload(channel: DataChannel, book: Book & { path: string }) {
  const file = await open(book.path, 'r');
  try {
    const buffer = Buffer.alloc(CHUNK_SIZE);
    while (channel.isOpen()) {
      const { bytesRead } = await file.read(buffer, 0, CHUNK_SIZE);
      if (!bytesRead) break;
      channel.sendMessageBinary(Buffer.from(buffer.subarray(0, bytesRead)));
      while (channel.isOpen() && channel.bufferedAmount() > CHUNK_SIZE * 64) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }
    if (channel.isOpen()) channel.sendMessage(JSON.stringify({ type: 'done' } satisfies Reply));
  } finally {
    await file.close();
  }
}

export interface ServerStatus {
  url: string;
  online: boolean;
}

// Joins every start server and keeps rejoining any that drop.
export async function share(
  urls: string[], folder: string, name: string, key: KeyObject,
  log: (line: string) => void = console.log,
  onStatus: (status: ServerStatus[]) => void = () => {},
  retryDelay = 5000,
) {
  const books = await scan(folder);
  const connections = new Set<PeerConnection>();
  const links = [...new Set(urls)].map((url) => ({ url, online: false, server: undefined as Server | undefined }));
  const timers = new Set<NodeJS.Timeout>();
  let stopped = false;

  const status = () => links.map(({ url, online }) => ({ url, online }));

  function serve(channel: DataChannel) {
    channel.onMessage((data) => {
      try {
        const request = JSON.parse(data as string) as Request;
        if (request.type === 'search') {
          const words = request.query.toLowerCase().split(/\s+/).filter(Boolean);
          const found = books
            .filter((book) => words.every((word) => `${book.title} ${name}`.toLowerCase().includes(word)))
            .slice(0, MAX_RESULTS)
            .map(({ path, ...book }) => book);
          channel.sendMessage(JSON.stringify({ type: 'results', books: found } satisfies Reply));
          return;
        }
        const book = books.find((b) => b.hash === request.hash);
        if (!book) return channel.close();
        log(`Sending "${book.title}"`);
        upload(channel, book).catch((error) => log(`Upload failed: ${error.message}`));
      } catch {
        channel.close();
      }
    });
  }

  async function answer(server: Server, from: string, offer: string) {
    const pc = new PeerConnection('author', { iceServers: stunServers() });
    connections.add(pc);
    pc.onStateChange((state) => {
      if (['closed', 'failed', 'disconnected'].includes(state) && connections.delete(pc)) {
        setImmediate(() => pc.close());
      }
    });
    pc.onDataChannel(serve);
    try {
      const sdp = await describe(pc, () => pc.setRemoteDescription(offer, 'offer' as never));
      server.send({ type: 'answer', to: from, sdp, signature: signData(key, answerPayload(offer, sdp)) });
    } catch (error) {
      log(`Could not answer a reader: ${(error as Error).message}`);
    }
  }

  async function join(link: (typeof links)[number]) {
    const retry = () => {
      link.online = false;
      if (stopped) return;
      onStatus(status());
      const timer = setTimeout(() => {
        timers.delete(timer);
        join(link);
      }, retryDelay);
      timers.add(timer);
    };
    try {
      const server = await connect(link.url);
      if (stopped) return server.close();
      link.server = server;
      server.onClose(retry);
      await new Promise<void>((resolve) => {
        // Closing triggers a retry.
        const timer = setTimeout(() => server.close(), 8000);
        server.onClose(() => {
          clearTimeout(timer);
          resolve();
        });
        server.onMessage((message) => {
          if (message.type === 'joined') {
            clearTimeout(timer);
            link.online = true;
            onStatus(status());
            resolve();
          }
          if (message.type === 'error') {
            log(`${link.url}: ${clean(String(message.message))}`);
            if (!link.online) server.close();
          }
          if (message.type === 'offer') answer(server, message.from, message.sdp);
        });
        server.send({
          type: 'join', name, key: publicKeyString(key),
          signature: signData(key, joinPayload(server.nonce, name)),
        });
      });
    } catch {
      retry();
    }
  }

  // Returns once every server has either accepted us or failed the first time.
  await Promise.all(links.map(join));

  return {
    books,
    status,
    stop() {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      for (const pc of connections) pc.close();
      connections.clear();
      for (const link of links) link.server?.close();
    },
  };
}

async function onlinePeers(url: string): Promise<Peer[]> {
  const server = await connect(url);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('the start server did not reply')), 8000);
      server.onClose(() => reject(new Error('server closed the connection')));
      server.onMessage((message) => {
        if (message.type === 'peers' && Array.isArray(message.peers)) {
          resolve(message.peers.slice(0, 100).filter(
            (p) => typeof p?.peer === 'string' && typeof p.name === 'string' && typeof p.key === 'string',
          ));
        }
        if (message.type === 'error') reject(new Error(clean(message.message)));
      });
      server.send({ type: 'peers' });
    });
  } finally {
    clearTimeout(timer);
    server.close();
  }
}

// Opens a direct channel to one author, sends a request and hands every reply to
// onData until it returns a value.
async function ask<T>(
  routes: Route[], key: string, request: Request, timeout: number,
  onData: (data: string | Buffer) => T | undefined,
): Promise<T> {
  let failure: unknown = new Error('no way to reach this author');
  for (const route of routes) {
    let received = false;
    try {
      return await askOnce(route, key, request, timeout, (data) => {
        received = true;
        return onData(data);
      });
    } catch (error) {
      if (received) throw error;
      failure = error;
    }
  }
  throw failure;
}

async function askOnce<T>(
  route: Route, key: string, request: Request, timeout: number,
  onData: (data: string | Buffer) => T | undefined,
): Promise<T> {
  const server = await connect(route.server);
  const pc = new PeerConnection('reader', { iceServers: stunServers() });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      const stalled = () => {
        clearTimeout(timer);
        timer = setTimeout(() => reject(new Error('no response; a direct connection may not be possible')), timeout);
      };
      stalled();

      let offer = '';
      server.onClose(() => reject(new Error('server closed the connection')));
      server.onMessage((message) => {
        if (message.type === 'error') reject(new Error(clean(message.message)));
        if (message.type !== 'answer' || message.from !== route.peer) return;
        if (!verifyData(key, answerPayload(offer, message.sdp), message.signature)) {
          return reject(new Error("the reply was not signed by this author's key"));
        }
        try {
          pc.setRemoteDescription(message.sdp, 'answer' as never);
        } catch (error) {
          reject(error);
        }
      });
      pc.onGatheringStateChange((state) => {
        if (state !== 'complete') return;
        offer = pc.localDescription()!.sdp;
        server.send({ type: 'offer', to: route.peer, sdp: offer });
      });

      const channel = pc.createDataChannel('libreseek');
      channel.onOpen(() => channel.sendMessage(JSON.stringify(request)));
      // Let messages that arrived just before the close be handled first.
      channel.onClosed(() => setImmediate(reject, new Error('the author closed the connection')));
      channel.onMessage((data) => {
        stalled();
        try {
          const value = onData(typeof data === 'string' ? data : Buffer.from(data as ArrayBuffer));
          if (value !== undefined) resolve(value);
        } catch (error) {
          reject(error);
        }
      });
    });
  } finally {
    clearTimeout(timer);
    pc.close();
    server.close();
  }
}

// Combines the authors from all start servers, then asks each one directly.
export async function search(urls: string[], query: string, timeout = 10_000): Promise<Result[]> {
  const servers = [...new Set(urls)];
  const lists = await Promise.allSettled(servers.map(onlinePeers));
  if (lists.every((list) => list.status === 'rejected')) throw new Error('No start server could be reached.');

  const authors = new Map<string, { name: string; key: string; routes: Route[] }>();
  lists.forEach((list, i) => {
    if (list.status !== 'fulfilled') return;
    for (const { peer, name, key } of list.value) {
      const author = authors.get(key) ?? { name, key, routes: [] };
      author.routes.push({ server: servers[i], peer });
      authors.set(key, author);
    }
  });

  const queue = [...authors.values()];
  const results: Result[] = [];
  const worker = async () => {
    for (let author = queue.pop(); author; author = queue.pop()) {
      const books = await ask(author.routes, author.key, { type: 'search', query }, timeout, (data) => {
        const reply = JSON.parse(data.toString()) as Reply;
        return reply.type === 'results' && Array.isArray(reply.books) ? reply.books.slice(0, MAX_RESULTS) : undefined;
      }).catch(() => []);
      for (const book of books) {
        const { title, file, size, hash } = book ?? {};
        if (typeof title !== 'string' || typeof file !== 'string' || !Number.isSafeInteger(size) || !/^[0-9a-f]{64}$/.test(hash)) continue;
        results.push({ title, file, size, hash, author: author.name, key: author.key, routes: author.routes });
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  return results;
}

export async function download(result: Result, folder: string, timeout = 30_000): Promise<string> {
  await mkdir(folder, { recursive: true });
  const name = clean(basename(result.file)).replace(/[<>:"/\\|?*]/g, '_').replace(/^\.+/, '') || result.hash;
  const target = join(folder, name);
  const partial = join(folder, `.${randomUUID()}.part`);
  const file = await open(partial, 'wx');

  try {
    const hash = createHash('sha256');
    let received = 0;
    await ask(result.routes, result.key, { type: 'get', hash: result.hash }, timeout, (data) => {
      if (typeof data === 'string') {
        if (received !== result.size || hash.digest('hex') !== result.hash) {
          throw new Error('the file did not match what was listed');
        }
        return true;
      }
      received += data.length;
      if (received > result.size) throw new Error('the author sent more than was listed');
      hash.update(data);
      writeFileSync(file.fd, data);
      return undefined;
    });
    await copyFile(partial, target, constants.COPYFILE_EXCL).catch((error) => {
      throw error.code === 'EEXIST' ? new Error(`${target} already exists`) : error;
    });
    return target;
  } finally {
    await file.close();
    await unlink(partial);
  }
}
