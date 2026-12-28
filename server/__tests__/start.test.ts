import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GhClient } from '../gh';
import { ProviderError } from '../providers/types';
import { startServer, type RunningServer, type ServerOptions } from '../start';

const offline: GhClient = {
  graphql: async () => { throw new ProviderError('failed', 'offline'); },
  rest: async () => { throw new ProviderError('failed', 'offline'); },
};

const running: RunningServer[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((server) => server.close()));
});

async function options(overrides: Partial<ServerOptions> = {}): Promise<ServerOptions> {
  const dir = await mkdtemp(join(tmpdir(), 'pear-start-'));
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({ codeHost: { provider: 'github', org: 'acme', repos: ['orders-api'] } }));
  const distDir = join(dir, 'dist');
  await mkdir(distDir);
  await writeFile(join(distDir, 'index.html'), '<p>board</p>');
  return { configPath, distDir, themesRoot: process.cwd(), port: 0, gh: offline, ...overrides };
}

async function start(overrides: Partial<ServerOptions> = {}) {
  const server = await startServer(await options(overrides));
  running.push(server);
  return server;
}

describe('startServer', () => {
  it('serves the API and the built files', async () => {
    const { url } = await start();
    expect((await fetch(`${url}/api/snapshot`)).status).toBe(200);
    expect(await (await fetch(url)).text()).toBe('<p>board</p>');
    const themes = (await (await fetch(`${url}/api/themes`)).json()) as { id: string }[];
    expect(themes.map((theme) => theme.id)).toContain('terminal');
  });

  it('rejects when the port is taken', async () => {
    const blocker = createServer();
    await new Promise<void>((done) => blocker.listen(0, '127.0.0.1', done));
    const { port } = blocker.address() as AddressInfo;
    await expect(startServer(await options({ port }))).rejects.toMatchObject({ code: 'EADDRINUSE' });
    blocker.close();
  });

  it('closes with an open event stream and frees the port', async () => {
    const server = await startServer(await options());
    const stream = await fetch(`${server.url}/api/events?client=a`);
    const reader = stream.body!.getReader();
    await reader.read();
    await server.close();
    await start({ port: Number(new URL(server.url).port) });
    await reader.cancel().catch(() => {});
  });

  it('closes during a running refresh', async () => {
    let release!: () => void;
    let started!: () => void;
    const held = new Promise<void>((done) => (release = done));
    const called = new Promise<void>((done) => (started = done));
    const hang = async (): Promise<never> => { started(); await held; throw new ProviderError('failed', 'late'); };
    const server = await startServer(await options({ gh: { graphql: hang, rest: hang } }));
    const refresh = fetch(`${server.url}/api/refresh`, { method: 'POST' }).catch(() => undefined);
    await called;
    await server.close();
    release();
    await refresh;
  });
});
