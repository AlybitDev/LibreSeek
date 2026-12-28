import { startServer } from './server.ts';

const port = Number(process.env.PORT ?? 8787);
await startServer(port);
console.log(`LibreSeek start server listening on port ${port}`);
