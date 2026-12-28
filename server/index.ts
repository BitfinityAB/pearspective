import { resolve } from 'node:path';
import { ConfigError } from './config';
import { startServer } from './start';

async function main() {
  const server = await startServer({
    configPath: resolve(process.cwd(), 'config.json'),
    distDir: resolve(process.cwd(), 'dist'),
    themesRoot: process.cwd(),
    port: 4100,
  });
  console.log(`pearspective API on ${server.url}`);

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => void server.close().then(() => process.exit(0)));
  }
}

main().catch((error) => {
  console.error(error instanceof ConfigError ? error.message : error);
  process.exit(1);
});
