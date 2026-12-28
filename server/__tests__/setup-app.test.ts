import { existsSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import type { GhClient } from '../gh';
import { ProviderError } from '../providers/types';
import { createSetupApp, ghScopes, missingScopes } from '../setup/app';

const HOST = 'setup.test';

interface Fake { activity?: string[]; search?: string[]; bots?: string[]; restError?: ProviderError; graphqlError?: ProviderError }

function fakeGh({ activity = ['orders-api', 'orders-web'], search = ['billing'], bots = [], restError, graphqlError }: Fake = {}): GhClient {
  return {
    async rest<T>() {
      if (restError) throw restError;
      return { login: 'alex' } as T;
    },
    async graphql<T>(query: string, variables: Record<string, unknown> = {}) {
      if (graphqlError) throw graphqlError;
      const reply = (data: unknown) => data as T;
      if (query.includes('organizations(')) return reply({ viewer: { organizations: { nodes: [{ login: 'acme' }] } } });
      if (query.includes('teams(')) return reply({ organization: { teams: { nodes: [{ slug: 'core' }] } } });
      if (/query\s*\{\s*viewer/.test(query)) return reply({ viewer: { login: 'alex' } });
      if (/reviewRequests/.test(query)) return reply({ search: { nodes: bots.map((login) => ({ reviews: { nodes: [{ author: { __typename: 'Bot', login } }] } })) } });
      if (/totalCount/.test(query)) return reply(Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`c${index}`, { pullRequests: { totalCount: 2 } }])));
      const text = String(variables.q ?? '');
      if (text.startsWith('is:pr')) return reply({ search: { nodes: activity.map((name) => ({ repository: { name } })), pageInfo: { hasNextPage: false, endCursor: null } } });
      return reply({ search: { nodes: search.map((name) => ({ name })) } });
    },
  };
}

const existing = {
  codeHost: { provider: 'github', org: 'acme', repos: ['orders-web'], localRepos: ['orders-web'] },
  reviewers: { aiReview: { name: 'Mine', logins: ['my-bot'], show: true } },
  pinned: ['PR_1'], theme: 'terminal', notifications: { enabled: true },
  issueTracker: { provider: 'jira', baseUrl: 'https://jira.example.com' },
};

async function setup(options: { gh?: GhClient; config?: unknown; scopes?: string[] | null } = {}) {
  const configPath = join(await mkdtemp(join(tmpdir(), 'pear-setup-')), 'config.json');
  if (options.config) await writeFile(configPath, JSON.stringify(options.config));
  const onDone = vi.fn();
  const app = createSetupApp({ configPath, gh: options.gh ?? fakeGh(), scopes: async () => (options.scopes === undefined ? ['repo', 'read:org'] : options.scopes), allowedHosts: [HOST], allowedOrigins: [], onDone });
  const api = request.agent(app).set('Host', HOST);
  return { api, app, configPath, onDone, read: async () => JSON.parse(await readFile(configPath, 'utf8')) };
}

describe('missingScopes', () => {
  it('accepts broader org scopes and fine-grained tokens', () => {
    expect(missingScopes(['repo', 'admin:org'])).toEqual([]);
    expect(missingScopes(['repo'])).toEqual(['read:org']);
    expect(missingScopes(null)).toEqual([]);
  });

  it('reads the scopes from the response headers', async () => {
    expect(await ghScopes(async () => ({ code: 0, stdout: "HTTP/2.0 200 OK\r\nX-Oauth-Scopes: repo, read:org\r\n\r\n{}", stderr: '' }))).toEqual(['repo', 'read:org']);
    expect(await ghScopes(async () => ({ code: 0, stdout: 'HTTP/2.0 200 OK\r\n\r\n{}', stderr: '' }))).toBeNull();
  });
});

describe('setup API', () => {
  it('reports the mode and whether setup can be cancelled', async () => {
    expect((await (await setup()).api.get('/api/mode')).body).toEqual({ mode: 'setup', canCancel: false });
    expect((await (await setup({ config: existing })).api.get('/api/mode')).body).toEqual({ mode: 'setup', canCancel: true });
  });

  it('reports the login, organisations and current choices', async () => {
    const { api } = await setup({ config: existing });
    const { body } = await api.get('/api/setup').expect(200);
    expect(body.auth).toEqual({ ok: true, login: 'alex' });
    // The personal account comes after the organisations.
    expect(body.orgs).toEqual(['acme', 'alex']);
    expect(body.current).toMatchObject({ org: 'acme', repos: ['orders-web'] });
  });

  it.each([
    ['missing-cli' as const],
    ['auth' as const],
  ])('reports %s', async (kind) => {
    const { api } = await setup({ gh: fakeGh({ restError: new ProviderError(kind, 'nope') }) });
    const { body } = await api.get('/api/setup').expect(200);
    expect(body.auth).toMatchObject({ ok: false, reason: kind });
    expect(body.auth.message).toContain('nope');
  });

  it('says how to install gh when it is missing', async () => {
    const { api } = await setup({ gh: fakeGh({ restError: new ProviderError('missing-cli', 'not installed') }) });
    const { body } = await api.get('/api/setup').expect(200);
    expect(body.auth.message).toContain('winget install --id GitHub.cli');
    expect(body.auth.message).toContain('quit Pearspective from the tray');
  });

  it('writes nothing when setup was cancelled while saving', async () => {
    let release!: () => void;
    let asked!: () => void;
    const held = new Promise<void>((done) => (release = done));
    const waiting = new Promise<void>((done) => (asked = done));
    const gh = fakeGh();
    const slow: GhClient = { rest: gh.rest, graphql: async (query, variables) => { asked(); await held; return gh.graphql(query, variables); } };
    const { api, configPath, onDone } = await setup({ config: existing, gh: slow });
    const before = await readFile(configPath, 'utf8');
    const saving = api.post('/api/setup').send({ org: 'acme', repos: ['orders-api'], reviewers: {} }).then((response) => response);
    await waiting;
    await api.post('/api/setup/cancel').expect(204);
    release();
    expect((await saving).status).toBe(409);
    expect(await readFile(configPath, 'utf8')).toBe(before);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('reports a missing scope with the command that adds it', async () => {
    const { api } = await setup({ scopes: ['repo'] });
    const { body } = await api.get('/api/setup').expect(200);
    expect(body.auth.reason).toBe('scope');
    expect(body.auth.message).toContain('gh auth refresh -s read:org');
  });

  it('preselects ranked repositories, or the current ones for the configured org', async () => {
    const fresh = await (await setup()).api.get('/api/setup/repos?org=acme').expect(200);
    // Active repositories lead; the rest of the owner's follow.
    expect(fresh.body.repos.map((repo: { name: string }) => repo.name)).toEqual(['orders-api', 'orders-web', 'billing']);
    expect(fresh.body.preselected).toEqual(['orders-api', 'orders-web', 'billing']);
    const again = await (await setup({ config: existing })).api.get('/api/setup/repos?org=acme').expect(200);
    expect(again.body.preselected).toEqual(['orders-web']);
  });

  it('preselects at most ten', async () => {
    const names = Array.from({ length: 14 }, (_, index) => `repo-${index}`);
    const { body } = await (await setup({ gh: fakeGh({ activity: names }) })).api.get('/api/setup/repos?org=acme').expect(200);
    expect(body.preselected).toHaveLength(10);
  });

  it('lists the organisation when there is no activity, and searches', async () => {
    const { api } = await setup({ gh: fakeGh({ activity: [] }) });
    expect((await api.get('/api/setup/repos?org=acme').expect(200)).body.repos.map((repo: { name: string }) => repo.name)).toEqual(['billing']);
    expect((await api.get('/api/setup/repos?org=acme&q=bill').expect(200)).body.repos.map((repo: { name: string }) => repo.name)).toEqual(['billing']);
  });

  it('offers known bots in their slot and unknown bots in both', async () => {
    const { api } = await setup({ gh: fakeGh({ bots: ['coderabbitai', 'house-bot'] }) });
    const { body } = await api.get('/api/setup/reviewers?org=acme&repos=orders-api').expect(200);
    expect(body.options.aiReview.map((tool: { name: string }) => tool.name)).toEqual(['CodeRabbit', 'House Bot']);
    expect(body.options.codeAnalysis.map((tool: { name: string }) => tool.name)).toEqual(['House Bot']);
    expect(body.selected.aiReview.name).toBe('CodeRabbit');
    expect(body.selected.codeAnalysis).toBeUndefined();
  });

  it('preselects the current reviewers', async () => {
    const { api } = await setup({ config: existing, gh: fakeGh({ bots: ['coderabbitai'] }) });
    const { body } = await api.get('/api/setup/reviewers?org=acme&repos=orders-web').expect(200);
    expect(body.selected.aiReview.name).toBe('Mine');
  });

  it('writes a new config with the teams and finishes once', async () => {
    const { api, read, onDone } = await setup();
    await api.post('/api/setup').send({ org: 'acme', repos: ['orders-api'], reviewers: {} }).expect(204);
    expect(await read()).toMatchObject({ codeHost: { provider: 'github', org: 'acme', repos: ['orders-api'], teams: ['core'], localRepos: [] }, reviewers: {} });
    await api.post('/api/setup').send({ org: 'acme', repos: ['orders-api'], reviewers: {} });
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('keeps other settings and can clear the reviewers', async () => {
    const { api, read } = await setup({ config: existing });
    await api.post('/api/setup').send({ org: 'acme', repos: ['orders-api'], reviewers: {} }).expect(204);
    expect(await read()).toMatchObject({ pinned: ['PR_1'], theme: 'terminal', notifications: { enabled: true }, issueTracker: { baseUrl: 'https://jira.example.com' }, reviewers: {}, codeHost: { localRepos: ['orders-web'] } });
  });

  it.each([
    [[] as string[]],
    [Array.from({ length: 11 }, (_, index) => `repo-${index}`)],
    [['bad name") { x']],
  ])('rejects the repository list %j', async (repos) => {
    const { api, configPath } = await setup();
    await api.post('/api/setup').send({ org: 'acme', repos, reviewers: {} }).expect(400);
    expect(existsSync(configPath)).toBe(false);
  });

  it('reports a gh failure without writing a file', async () => {
    const { api, configPath, onDone } = await setup({ gh: fakeGh({ graphqlError: new ProviderError('failed', 'gh timed out') }) });
    const response = await api.post('/api/setup').send({ org: 'acme', repos: ['orders-api'], reviewers: {} });
    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(response.body.error).toBe('gh timed out');
    expect(existsSync(configPath)).toBe(false);
    expect(onDone).not.toHaveBeenCalled();
  });

  it('cancels only when there is a config to go back to', async () => {
    await (await setup()).api.post('/api/setup/cancel').expect(400);
    const { api, onDone } = await setup({ config: existing });
    await api.post('/api/setup/cancel').expect(204);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('refuses an unknown host', async () => {
    const { app } = await setup();
    await request(app).get('/api/setup').set('Host', 'attacker.example').expect(403);
  });
});
