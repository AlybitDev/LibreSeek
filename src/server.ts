// The start server: it only lets people find each other. It holds no books,
// no book lists and sees no searches.
import { randomBytes, randomUUID } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import { clean, isPublicKey, joinPayload, verifyData, type FromServer, type ToServer } from './protocol.ts';

interface Client {
  socket: WebSocket;
  nonce: string;
  author?: { name: string; key: string };
}

export type StartServer = WebSocketServer & { authors(): number; stop(): void };

const MAX_CLIENTS = 1000;
const VISITOR_TIMEOUT = 10 * 60_000; // anyone who has not joined as an author

export function startServer(port: number, maxClients = MAX_CLIENTS): Promise<StartServer> {
  const clients = new Map<string, Client>();
  const server = new WebSocketServer({ port, maxPayload: 64 * 1024 });
  const send = (socket: WebSocket, message: FromServer) => socket.send(JSON.stringify(message));

  server.on('connection', (socket) => {
    if (clients.size >= maxClients) return socket.close(1013, 'server full');
    const id = randomUUID();
    const client: Client = { socket, nonce: randomBytes(16).toString('hex') };
    clients.set(id, client);
    const timer = setTimeout(() => client.author || socket.terminate(), VISITOR_TIMEOUT);
    socket.on('close', () => {
      clearTimeout(timer);
      clients.delete(id);
    });
    socket.on('error', () => socket.terminate());
    socket.on('message', (raw) => {
      try {
        handle(id, client, JSON.parse(raw.toString()));
      } catch {
        send(socket, { type: 'error', message: 'bad message' });
      }
    });
    send(socket, { type: 'hello', nonce: client.nonce });
  });

  function handle(id: string, client: Client, message: ToServer) {
    const fail = (text: string) => send(client.socket, { type: 'error', message: text });
    switch (message.type) {
      case 'join': {
        const { name, key, signature } = message;
        if (!isPublicKey(key) || !verifyData(key, joinPayload(client.nonce, name), signature)) return fail('bad signature');
        client.author = { name: clean(name), key };
        return send(client.socket, { type: 'joined' });
      }
      case 'peers': {
        const peers = [...clients]
          .flatMap(([peer, { author }]) => (author ? [{ peer, ...author }] : []))
          // A random sample, so a large network still fits in one message.
          .sort(() => Math.random() - 0.5)
          .slice(0, 100);
        return send(client.socket, { type: 'peers', peers });
      }
      case 'offer':
      case 'answer': {
        const target = clients.get(message.to);
        if (!target) return fail('that author is offline');
        const { to, ...rest } = message;
        return send(target.socket, { ...rest, from: id } as FromServer);
      }
    }
  }

  return new Promise((resolve, reject) => {
    server.once('listening', () => resolve(Object.assign(server, {
      authors: () => [...clients.values()].filter((client) => client.author).length,
      stop() {
        for (const socket of server.clients) socket.terminate();
        server.close();
      },
    })));
    server.once('error', reject);
  });
}
