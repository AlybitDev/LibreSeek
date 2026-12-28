// Shared by the server, the client and (later) the browser version.
import { createHash, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';

export interface Book {
  title: string;
  file: string;
  size: number;
  hash: string; // sha256 of the content, hex
}

export interface Peer {
  peer: string; // connection id, valid while they are online
  name: string; // pen name, chosen by the author
  key: string; // Ed25519 public key, base64 DER
}

// One way to reach an author: a start server and their connection id on it.
export interface Route {
  server: string;
  peer: string;
}

export type Result = Book & { author: string; key: string; routes: Route[] };

// Between a client and the start server. No books or searches go here.
export type ToServer =
  | { type: 'join'; name: string; key: string; signature: string }
  | { type: 'peers' }
  | { type: 'offer'; to: string; sdp: string }
  | { type: 'answer'; to: string; sdp: string; signature: string };

export type FromServer =
  | { type: 'hello'; nonce: string }
  | { type: 'joined' }
  | { type: 'peers'; peers: Peer[] }
  | { type: 'offer'; from: string; sdp: string }
  | { type: 'answer'; from: string; sdp: string; signature: string }
  | { type: 'error'; message: string };

// Directly between reader and author, over the data channel.
export type Request = { type: 'search'; query: string } | { type: 'get'; hash: string };
export type Reply = { type: 'results'; books: Book[] } | { type: 'done' } | { type: 'busy' } | { type: 'failed' };

export const CHUNK_SIZE = 16 * 1024;
export const MAX_BOOKS = 500;
export const MAX_RESULTS = 100;
export const MAX_BOOK_SIZE = 500 * 1024 * 1024; // limits what a stranger can make you store

export const publicKeyString = (key: KeyObject) =>
  createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64');

export const fingerprint = (key: string) =>
  createHash('sha256').update(key).digest('hex').slice(0, 12);

// Only the one standard spelling of an Ed25519 key, so it cannot be padded.
export function isPublicKey(key: unknown): key is string {
  if (typeof key !== 'string' || key.length > 100) return false;
  try {
    const parsed = createPublicKey({ key: Buffer.from(key, 'base64'), type: 'spki', format: 'der' });
    return parsed.asymmetricKeyType === 'ed25519' && parsed.export({ type: 'spki', format: 'der' }).toString('base64') === key;
  } catch {
    return false;
  }
}

export const signData = (key: KeyObject, data: unknown[]) =>
  sign(null, Buffer.from(JSON.stringify(data)), key).toString('base64');

export function verifyData(publicKey: string, data: unknown[], signature: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), type: 'spki', format: 'der' });
    return verify(null, Buffer.from(JSON.stringify(data)), key, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

// What gets signed. The nonce and the offer tie a signature to one connection.
export const joinPayload = (nonce: string, name: string) => ['join', nonce, name];
export const answerPayload = (offer: string, answer: string) => ['answer', offer, answer];

// Text from strangers is printed to a terminal or used in filenames.
export const clean = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, 200);
