import type { SetupChoice, SetupRepos, SetupReviewers, SetupState } from '../../../shared/setup';

export interface SetupApi {
  state(): Promise<SetupState>;
  repos(org: string, q?: string): Promise<SetupRepos>;
  reviewers(org: string, repos: string[]): Promise<SetupReviewers>;
  save(choice: SetupChoice): Promise<void>;
  cancel(): Promise<void>;
}

async function ok(response: Response): Promise<Response> {
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error ?? `${response.status} ${response.statusText}`);
  }
  return response;
}

const get = <T>(url: string): Promise<T> => fetch(url).then(ok).then((response) => response.json() as Promise<T>);

export function createSetupApi(): SetupApi {
  return {
    state: () => get('/api/setup'),
    repos: (org, q = '') => get(`/api/setup/repos?org=${encodeURIComponent(org)}&q=${encodeURIComponent(q)}`),
    reviewers: (org, repos) => get(`/api/setup/reviewers?org=${encodeURIComponent(org)}&repos=${encodeURIComponent(repos.join(','))}`),
    save: async (choice) => {
      await ok(await fetch('/api/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(choice) }));
    },
    cancel: async () => {
      await ok(await fetch('/api/setup/cancel', { method: 'POST' }));
    },
  };
}
