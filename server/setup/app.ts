import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import express, { type Express } from 'express';
import { z } from 'zod';
import { readableName, REVIEWER_SLOTS } from '../../shared/reviewers';
import type { SetupAuth, SetupRepos, SetupReviewers, SetupState } from '../../shared/setup';
import { MAX_REPOS } from '../../shared/types';
import { jsonErrors, localOnly } from '../app';
import { ConfigStore, reviewerClassesOf, type Config } from '../config';
import { spawnGh, type GhClient, type ProcessRunner } from '../gh';
import { GithubProvider, viewerOrganizations } from '../providers/codehost/github/provider';
import { ProviderError } from '../providers/types';
import { buildConfig, preselect, rankCandidates, reviewerCandidates } from './setup-lib';

const ACTIVITY_DAYS = 90;
const MAX_CANDIDATES = 30;
const NO_CLASSES = { 'ai-review': [], 'code-analysis': [] };

// Names are interpolated into GraphQL queries, so nothing but GitHub's own characters gets through.
const Name = z.string().regex(/^[A-Za-z0-9._-]+$/);
const Tool = z.object({ name: z.string().min(1), logins: z.array(z.string().min(1)).min(1), short: z.string().min(1).optional(), show: z.boolean() }).strict();
const Choice = z.object({
  org: Name,
  repos: z.array(Name).min(1).max(MAX_REPOS),
  reviewers: z.object({ aiReview: Tool.optional(), codeAnalysis: Tool.optional() }).strict(),
});

export interface SetupDeps {
  configPath: string;
  gh: GhClient;
  scopes: () => Promise<string[] | null>;
  allowedHosts: string[];
  allowedOrigins: string[];
  onDone: () => void;
}

/** Null when the token reports no scopes (fine-grained tokens), so there is nothing to check. */
export async function ghScopes(runner: ProcessRunner = spawnGh): Promise<string[] | null> {
  try {
    const { stdout } = await runner(['api', '-i', 'user']);
    const header = /^x-oauth-scopes:(.*)$/im.exec(stdout);
    return header ? header[1]!.split(',').map((scope) => scope.trim()).filter(Boolean) : null;
  } catch {
    return null;
  }
}

export function missingScopes(granted: string[] | null): string[] {
  if (!granted) return [];
  const missing: string[] = [];
  if (!granted.includes('repo')) missing.push('repo');
  if (!['read:org', 'write:org', 'admin:org'].some((scope) => granted.includes(scope))) missing.push('read:org');
  return missing;
}

export function createSetupApp({ configPath, gh, scopes, allowedHosts, allowedOrigins, onDone }: SetupDeps): Express {
  const app = express();
  app.use('/api', localOnly(allowedHosts, allowedOrigins));
  app.use(express.json());

  // Claimed by whichever of save and cancel gets there first, so a slow save cannot undo a cancel.
  let done = false;

  const current = async (): Promise<Config | undefined> => (existsSync(configPath) ? (await ConfigStore.open(configPath)).get() : undefined);
  const providerFor = (org: string, config?: Config) => new GithubProvider(gh, org, config ? reviewerClassesOf(config) : NO_CLASSES);

  async function auth(): Promise<SetupAuth> {
    try {
      const { login } = await gh.rest<{ login: string }>('user');
      const missing = missingScopes(await scopes());
      if (missing.length) return { ok: false, reason: 'scope', message: `gh is missing the ${missing.join(' and ')} scope. Run \`gh auth refresh -s ${missing.join(',')}\`.` };
      return { ok: true, login };
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      // A running process keeps its old PATH, so a freshly installed gh needs a restart to be seen.
      const fix = error.kind === 'missing-cli' ? ' Install it with `winget install --id GitHub.cli`, run `gh auth login`, then quit Pearspective from the tray and start it again.' : '';
      return { ok: false, reason: error.kind === 'missing-cli' || error.kind === 'auth' ? error.kind : 'failed', message: `${error.message}${fix}` };
    }
  }

  app.get('/api/mode', (_req, res) => res.json({ mode: 'setup', canCancel: existsSync(configPath) }));

  app.get('/api/setup', async (_req, res) => {
    const config = await current();
    const status = await auth();
    const state: SetupState = {
      auth: status,
      // A personal account owns repositories too, and GitHub's `org:` search accepts it.
      orgs: status.ok ? [...new Set([...(await viewerOrganizations(gh)), status.login])] : [],
      current: config ? { org: config.codeHost.org, repos: config.codeHost.repos, reviewers: config.reviewers } : null,
    };
    res.json(state);
  });

  app.get('/api/setup/repos', async (req, res) => {
    const org = Name.safeParse(req.query.org);
    if (!org.success) {
      res.status(400).json({ error: 'org is required' });
      return;
    }
    const text = String(req.query.q ?? '').trim();
    const config = await current();
    const chosen = config?.codeHost.org === org.data ? config.codeHost.repos : [];
    const provider = providerFor(org.data);
    let activity = text ? await provider.listRepos(text) : (await provider.rankReposByActivity(ACTIVITY_DAYS)).slice(0, MAX_CANDIDATES);
    if (!text && activity.length === 0) activity = (await provider.listRepos('')).slice(0, MAX_CANDIDATES);
    const names = [...new Set([...activity.map((repo) => repo.name), ...(text ? [] : chosen)])];
    const known = names.map((name) => activity.find((repo) => repo.name === name) ?? { name });
    const repos = rankCandidates([], known, await provider.openCounts(names)).map(({ cloned: _cloned, ...repo }) => repo);
    const reply: SetupRepos = { repos, preselected: chosen.length ? chosen : preselect(repos) };
    res.json(reply);
  });

  app.get('/api/setup/reviewers', async (req, res) => {
    const org = Name.safeParse(req.query.org);
    const repos = z.array(Name).min(1).max(MAX_REPOS).safeParse(String(req.query.repos ?? '').split(',').filter(Boolean));
    if (!org.success || !repos.success) {
      res.status(400).json({ error: 'org and repos are required' });
      return;
    }
    const config = await current();
    const existing = config?.codeHost.org === org.data ? config.reviewers : undefined;
    const { bySlot, unknown } = reviewerCandidates(await providerFor(org.data).reviewingBots(repos.data), existing);
    const others = unknown.map((bot) => ({ name: readableName(bot.login), logins: [bot.login], show: true }));
    const reply: SetupReviewers = { options: { aiReview: [], codeAnalysis: [] }, selected: {} };
    for (const slot of REVIEWER_SLOTS) {
      reply.options[slot] = [...bySlot[slot].map((candidate) => candidate.slotConfig), ...others];
      // A slot left empty on purpose stays empty on a re-run.
      const selected = existing ? existing[slot] : bySlot[slot][0]?.slotConfig;
      if (selected) reply.selected[slot] = selected;
    }
    res.json(reply);
  });

  app.post('/api/setup', async (req, res) => {
    const choice = Choice.safeParse(req.body);
    if (!choice.success) {
      res.status(400).json({ error: `Pick an organisation and 1 to ${MAX_REPOS} repositories.` });
      return;
    }
    const { org, repos, reviewers } = choice.data;
    const existing = await current();
    const account = await providerFor(org).checkAuth();
    if (!account.ok) {
      res.status(502).json({ error: account.message });
      return;
    }
    if (done) {
      res.status(409).json({ error: 'Setup was already finished or cancelled.' });
      return;
    }
    done = true;
    const config = buildConfig({ org, repos, reviewers, teams: account.viewer.teams.map((team) => team.slug), localRepos: existing?.codeHost.org === org ? existing.codeHost.localRepos : [] }, existing);
    try {
      if (existing) await (await ConfigStore.open(configPath)).save(config);
      else await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
    } catch (error) {
      done = false;
      throw error;
    }
    res.status(204).end();
    onDone();
  });

  app.post('/api/setup/cancel', (_req, res) => {
    if (!existsSync(configPath)) {
      res.status(400).json({ error: 'There is no setup to go back to.' });
      return;
    }
    res.status(204).end();
    if (done) return;
    done = true;
    onDone();
  });

  app.use('/api', jsonErrors);
  return app;
}
