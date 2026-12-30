import { cp, rm } from 'node:fs/promises';
import { build } from 'esbuild';

const out = 'build/desktop';
await rm(out, { recursive: true, force: true });
await build({
  entryPoints: ['desktop/main.ts'],
  outfile: `${out}/main.mjs`,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
});
// db.ts looks for its migrations beside the file it is bundled into.
await cp('server/storage/migrations', `${out}/migrations`, { recursive: true });
await cp('desktop/preload.cjs', `${out}/preload.cjs`);
