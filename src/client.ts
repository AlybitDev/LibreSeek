import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { download, loadKey, search, share } from './peer.ts';
import { clean, fingerprint, publicKeyString } from './protocol.ts';

const USAGE = `LibreSeek

  share <folder> --name "Your pen name"   offer your books while this runs
  search [words]                          list books that are online
  get <id> [--to folder]                  download a book (id comes from search)

  --server ws://host:8787   repeat for several start servers,
                            or set LIBRESEEK_SERVER to a comma-separated list`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    server: { type: 'string', multiple: true },
    name: { type: 'string' },
    to: { type: 'string', default: 'downloads' },
  },
});
const [command, ...rest] = positionals;
const servers = values.server ?? (process.env.LIBRESEEK_SERVER ?? 'ws://localhost:8787').split(',');
const id = (key: string, hash: string) => `${fingerprint(key)}-${hash.slice(0, 12)}`;

try {
  if (command === 'share' && rest[0] && values.name) {
    const key = await loadKey(process.env.LIBRESEEK_HOME ?? join(homedir(), '.libreseek'));
    let last = '';
    const session = await share(servers, rest[0], values.name, key, console.log, (status) => {
      const line = status.map((s) => `${s.url} ${s.online ? 'online' : 'offline, retrying'}`).join(', ');
      if (line !== last) console.log((last = line));
    });
    console.log(`Sharing ${session.books.length} book(s) as ${values.name} [${fingerprint(publicKeyString(key))}]`);
    for (const book of session.books) console.log(`  ${clean(book.title)}`);
    console.log('Readers can see your IP address when they connect. Press Ctrl+C to stop.');
    process.on('SIGINT', () => process.exit(0));
  } else if (command === 'search') {
    const results = await search(servers, rest.join(' '));
    if (!results.length) console.log('No books found.');
    for (const r of results) {
      console.log(`${id(r.key, r.hash)}  ${clean(r.title)}  by ${clean(r.author)}  (${(r.size / 1024).toFixed(0)} KB)`);
    }
    process.exit(0);
  } else if (command === 'get' && rest[0]) {
    const result = (await search(servers, rest[0].split('-')[1] ?? '')).find((r) => id(r.key, r.hash) === rest[0]);
    if (!result) throw new Error('No online book has that id.');
    console.log(`Saved ${await download(result, values.to)}`);
    process.exit(0);
  } else {
    console.log(USAGE);
    process.exit(command ? 1 : 0);
  }
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
