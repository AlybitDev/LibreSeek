// Bundles each desktop app into dist/<name>.
import { copyFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';

for (const name of await readdir('app')) {
  if (name === 'shared') continue;
  await build({
    entryPoints: [`app/${name}/main.ts`],
    outfile: `dist/${name}/main.cjs`,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['electron', 'node-datachannel', 'bufferutil', 'utf-8-validate'],
    logLevel: 'warning',
  });
  for (const file of ['index.html', 'preload.cjs', 'renderer.js']) {
    await copyFile(`app/${name}/${file}`, `dist/${name}/${file}`);
  }
  await copyFile('app/shared/style.css', `dist/${name}/style.css`);
}
