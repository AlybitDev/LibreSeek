# LibreSeek

Authors share their own books straight from their computer to readers.

## Run it

Needs Node 22.18 or newer.

```sh
npm install

# Each of these in its own terminal; the first two keep running.
npm run server                                             # a start server
npm run client -- share ~/my-books --name "Your pen name"  # an author
npm run client -- search dragon                            # a reader
npm run client -- get <id from search>
npm test
```

Across the internet, add `--server ws://your-host:8787`. Repeat `--server` to use
several start servers. Put public servers behind TLS and use `wss://`.

## Desktop app

```sh
npm run app          # run it
npm run dist:client  # build installers into release/client
npm run server-app   # the start server, in a window
npm run dist:server  # its installers, into release/server
```

Installers are built for the system you run this on. On Ubuntu 24.04 and newer,
use the `.deb`: the AppImage is blocked by the system's sandbox rule.

## How it works

- A start server only lets people find each other. It holds no books or book lists.
- Searches and book files go directly between reader and author.
- Clients join every start server listed, and rejoin any that drop.
- Files travel over WebRTC, so a browser client can join the same network later.
- Authors sign each WebRTC connection answer with a key kept in `~/.libreseek`. Keep it to keep your identity.
- Downloads are checked against the listed SHA-256.

## Limits

- No relay: some strict networks cannot connect.
- Authors must be online to be found or downloaded from.
- Start servers do not talk to each other. You see authors on the ones you listed.
- A search connects to each online author (up to 100 per start server).
- Peers can see each other's IP address.
- Books over 500 MB are not shared or downloaded.
- Anonymous readers share an author's limited slots, so a determined one can crowd out others.
- A start server takes up to 1000 connections. Rate limit public ones in front of it.
- A STUN server (Google's by default) is used to find public addresses. Change it with `LIBRESEEK_STUN`.
- A start server could pair a pen name with the wrong key. Compare the fingerprint the author's
  client prints with the part of the book id before the hyphen, using a channel you trust.
- Not tested across the internet yet.
