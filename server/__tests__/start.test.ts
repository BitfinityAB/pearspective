import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { makePr } from '../../test/factories';
import { Store } from '../storage/store';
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

const account: GhClient = {
  async graphql<T>(query: string) {
    return (query.includes('teams(') ? { organization: { teams: { nodes: [] } } } : { viewer: { login: 'alex' } }) as T;
  },
  rest: async <T>() => ({ login: 'alex' }) as T,
};

const json = async (url: string) => (await fetch(url)).json() as Promise<any>;
const save = (url: string, org: string) =>
  fetch(`${url}/api/setup`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ org, repos: ['orders-api'], reviewers: {} }) });

async function modeBecomes(url: string, mode: string) {
  await vi.waitFor(async () => expect((await json(`${url}/api/mode`)).mode).toBe(mode), { timeout: 10_000 });
}

describe('startServer setup mode', () => {
  it('runs setup when there is no config, then the dashboard on the same port', async () => {
    const opts = await options({ setup: 'if-missing', gh: account });
    await rm(opts.configPath);
    const server = await startServer(opts);
    running.push(server);
    expect((await json(`${server.url}/api/mode`)).mode).toBe('setup');
    expect((await fetch(`${server.url}/api/snapshot`)).status).toBe(404);
    expect(await (await fetch(server.url)).text()).toBe('<p>board</p>');
    expect((await save(server.url, 'acme')).status).toBe(204);
    await modeBecomes(server.url, 'dashboard');
    expect((await json(`${server.url}/api/snapshot`)).settings.org).toBe('acme');
  });

  it('still refuses to start without a config unless setup is allowed', async () => {
    const opts = await options();
    await rm(opts.configPath);
    await expect(startServer(opts)).rejects.toThrow('Run `npm run setup` first');
  });

  it('leaves the config untouched when setup is cancelled', async () => {
    const opts = await options({ setup: 'if-missing', gh: account });
    const before = await readFile(opts.configPath, 'utf8');
    const server = await startServer(opts);
    running.push(server);
    const stream = await fetch(`${server.url}/api/events?client=a`);
    await server.runSetup();
    expect((await json(`${server.url}/api/mode`))).toEqual({ mode: 'setup', canCancel: true });
    expect((await fetch(`${server.url}/api/setup/cancel`, { method: 'POST' })).status).toBe(204);
    await modeBecomes(server.url, 'dashboard');
    expect(await readFile(opts.configPath, 'utf8')).toBe(before);
    await stream.body!.cancel().catch(() => {});
  });

  it('shows nothing from the old organisation after switching', async () => {
    const opts = await options({ gh: account });
    const pr = makePr({ repo: 'orders-api' });
    const database = Store.open(join(dirname(opts.configPath), 'pearspective.db'));
    database.saveRefresh({ org: 'acme', host: 'github.com', fetchedAt: '2026-11-23T08:00:00.000Z', viewer: { login: 'alex', teams: [] }, upserted: [pr], removedIds: [], overviewIds: [pr.id], mine: { authored: [], requested: [], team: [] } });
    database.close();
    const server = await startServer(opts);
    running.push(server);
    expect((await json(`${server.url}/api/snapshot`)).prs).toHaveLength(1);
    await server.runSetup();
    expect((await save(server.url, 'globex')).status).toBe(204);
    await modeBecomes(server.url, 'dashboard');
    const snapshot = await json(`${server.url}/api/snapshot`);
    expect(snapshot.settings.org).toBe('globex');
    expect(snapshot.prs).toEqual([]);
  });
});
