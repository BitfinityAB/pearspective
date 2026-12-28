// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SetupState } from '../../../shared/setup';
import type { SetupApi } from '../setup/api';
import { SetupScreen } from '../setup/SetupScreen';

const tool = (name: string) => ({ name, logins: [name.toLowerCase()], show: true });
const names = Array.from({ length: 11 }, (_, index) => `repo-${index}`);
const ready: SetupState = { auth: { ok: true, login: 'alex' }, orgs: ['acme'], current: null };

function fakeApi(overrides: Partial<SetupApi> = {}) {
  return {
    state: vi.fn(async () => ready),
    repos: vi.fn(async () => ({ repos: names.map((name) => ({ name, openCount: 2 })), preselected: names.slice(0, 10) })),
    reviewers: vi.fn(async () => ({ options: { aiReview: [tool('Copilot')], codeAnalysis: [] }, selected: { aiReview: tool('Copilot') } })),
    save: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    ...overrides,
  } satisfies SetupApi;
}

function show(api: SetupApi, canCancel = false) {
  const onDone = vi.fn();
  render(<SetupScreen api={api} canCancel={canCancel} onDone={onDone} />);
  return { onDone, user: userEvent.setup() };
}

const openButton = () => screen.getByRole('button', { name: 'Open board' });
const box = (name: string) => screen.getByRole('checkbox', { name: new RegExp(`^${name}\\b`) });

afterEach(cleanup);

describe('SetupScreen', () => {
  it('shows the login and the preselected repositories, and limits the choice to ten', async () => {
    show(fakeApi());
    expect(await screen.findByText(/logged in as alex/)).toBeInTheDocument();
    await waitFor(() => expect(box('repo-0')).toBeChecked());
    expect(box('repo-10')).toBeDisabled();
  });

  it('says it is loading while the repository list is on its way', async () => {
    let arrive!: (value: Awaited<ReturnType<SetupApi['repos']>>) => void;
    const repos = () => new Promise<Awaited<ReturnType<SetupApi['repos']>>>((done) => (arrive = done));
    show(fakeApi({ repos }));
    expect(await screen.findByText('Loading repositories…')).toBeInTheDocument();
    arrive({ repos: [{ name: 'late', openCount: 1 }], preselected: [] });
    await waitFor(() => expect(screen.queryByText('Loading repositories…')).not.toBeInTheDocument());
  });

  it('offers None and sends the choice', async () => {
    const api = fakeApi();
    const { user, onDone } = show(api);
    await waitFor(() => expect(openButton()).toBeEnabled());
    expect(within(screen.getByLabelText('AI reviewer')).getByRole('option', { name: 'None' })).toBeInTheDocument();
    expect(within(screen.getByLabelText('Code analysis')).getByRole('option', { name: 'None' })).toBeInTheDocument();
    await user.click(openButton());
    expect(api.save).toHaveBeenCalledWith({ org: 'acme', repos: names.slice(0, 10), reviewers: { aiReview: tool('Copilot') } });
    await waitFor(() => expect(onDone).toHaveBeenCalled());
  });

  it('keeps None when chosen', async () => {
    const api = fakeApi();
    const { user } = show(api);
    await waitFor(() => expect(openButton()).toBeEnabled());
    await user.selectOptions(screen.getByLabelText('AI reviewer'), '');
    await user.click(openButton());
    expect(api.save).toHaveBeenCalledWith(expect.objectContaining({ reviewers: {} }));
  });

  it('cannot open the board without a repository', async () => {
    const { user } = show(fakeApi({ repos: async () => ({ repos: [{ name: 'only', openCount: 0 }], preselected: [] }) }));
    await screen.findByRole('checkbox');
    expect(openButton()).toBeDisabled();
    await user.click(box('only'));
    await waitFor(() => expect(openButton()).toBeEnabled());
  });

  it('shows a gh problem and tries again', async () => {
    const state = vi.fn<SetupApi['state']>().mockResolvedValueOnce({ auth: { ok: false, reason: 'auth', message: 'gh is not logged in.' }, orgs: [], current: null }).mockResolvedValue(ready);
    const { user } = show(fakeApi({ state }));
    expect(await screen.findByText('gh is not logged in.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/logged in as alex/)).toBeInTheDocument();
  });

  it('keeps the selection when saving fails', async () => {
    const save = vi.fn<SetupApi['save']>().mockRejectedValueOnce(new Error('gh timed out')).mockResolvedValue(undefined);
    const { user, onDone } = show(fakeApi({ save }));
    await waitFor(() => expect(openButton()).toBeEnabled());
    await user.click(openButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('gh timed out');
    expect(box('repo-0')).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
  });

  it('retries a failed repository load', async () => {
    const repos = vi.fn<SetupApi['repos']>().mockRejectedValueOnce(new Error('rate limit')).mockResolvedValue({ repos: [{ name: 'late', openCount: 1 }], preselected: ['late'] });
    const { user } = show(fakeApi({ repos }));
    expect(await screen.findByRole('alert')).toHaveTextContent('rate limit');
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(box('late')).toBeChecked());
  });

  it('retries a failed save with what is on screen now', async () => {
    const save = vi.fn<SetupApi['save']>().mockRejectedValueOnce(new Error('gh timed out')).mockResolvedValue(undefined);
    const { user } = show(fakeApi({ save }));
    await waitFor(() => expect(openButton()).toBeEnabled());
    await user.click(openButton());
    await screen.findByRole('alert');
    await user.click(box('repo-0'));
    await waitFor(() => expect(openButton()).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1]![0].repos).toEqual(names.slice(1, 10));
  });

  it('cannot be cancelled while saving', async () => {
    const { user } = show(fakeApi({ save: () => new Promise<void>(() => undefined) }), true);
    await waitFor(() => expect(openButton()).toBeEnabled());
    await user.click(openButton());
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  });

  it('shows why a search failed and searches again', async () => {
    let fail = true;
    const repos: SetupApi['repos'] = async (_org, q) => {
      if (!q) return { repos: [{ name: 'first', openCount: 1 }], preselected: ['first'] };
      if (fail) throw new Error('rate limit');
      return { repos: [{ name: 'billing', openCount: 1 }], preselected: [] };
    };
    const { user } = show(fakeApi({ repos }));
    await screen.findByRole('checkbox');
    await user.type(screen.getByRole('searchbox'), 'bill');
    expect(await screen.findByRole('alert')).toHaveTextContent('rate limit');
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('checkbox', { name: /^billing\b/ })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('says when a search finds nothing', async () => {
    const repos: SetupApi['repos'] = async (_org, q) => ({ repos: q ? [] : [{ name: 'first', openCount: 1 }], preselected: [] });
    const { user } = show(fakeApi({ repos }));
    await screen.findByRole('checkbox');
    await user.type(screen.getByRole('searchbox'), 'zzz');
    expect(await screen.findByText('No repositories match “zzz”.')).toBeInTheDocument();
  });

  it('keeps a box ticked while the first list was still loading', async () => {
    let arrive!: (value: Awaited<ReturnType<SetupApi['repos']>>) => void;
    const repos: SetupApi['repos'] = (_org, q) =>
      q ? Promise.resolve({ repos: [{ name: 'billing', openCount: 1 }], preselected: [] }) : new Promise((done) => (arrive = done));
    const { user } = show(fakeApi({ repos }));
    await user.type(await screen.findByRole('searchbox'), 'bill');
    await user.click(await screen.findByRole('checkbox', { name: /^billing\b/ }));
    arrive({ repos: [{ name: 'first', openCount: 1 }], preselected: ['first'] });
    await screen.findByRole('checkbox', { name: /^first\b/ });
    expect(box('billing')).toBeChecked();
  });

  it('lets every organisation be chosen', async () => {
    const api = fakeApi({ state: async () => ({ ...ready, orgs: ['acme', 'globex'] }) });
    const { user } = show(api);
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Organisation' }), 'globex');
    await waitFor(() => expect(api.repos).toHaveBeenCalledWith('globex'));
  });

  it('takes a typed organisation when gh lists none', async () => {
    const api = fakeApi({ state: async () => ({ ...ready, orgs: [] }) });
    const { user } = show(api);
    await user.type(await screen.findByRole('textbox', { name: 'Organisation' }), 'acme{Enter}');
    await waitFor(() => expect(api.repos).toHaveBeenCalledWith('acme'));
  });

  it('offers Cancel only when there is something to go back to', async () => {
    show(fakeApi());
    await screen.findByText(/logged in as alex/);
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    cleanup();
    const api = fakeApi();
    const { user } = show(api, true);
    await user.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(api.cancel).toHaveBeenCalled();
  });
});
