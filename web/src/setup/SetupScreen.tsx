import { useCallback, useEffect, useRef, useState } from 'react';
import { REVIEWER_SLOTS, type ReviewerSlotKey } from '../../../shared/reviewers';
import type { SetupReviewers, SetupSelection, SetupState } from '../../../shared/setup';
import { MAX_REPOS, type RepoRef } from '../../../shared/types';
import type { SetupApi } from './api';

const SLOT_LABEL: Record<ReviewerSlotKey, string> = { aiReview: 'AI reviewer', codeAnalysis: 'Code analysis' };
const DEBOUNCE_MS = 300;

type Source = 'state' | 'repos' | 'search' | 'reviewers' | 'save' | 'cancel';
interface Failure { source: Source; message: string; retry: () => void }

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function SetupScreen({ api, canCancel, onDone }: { api: SetupApi; canCancel: boolean; onDone: () => void }) {
  const [state, setState] = useState<SetupState | null>(null);
  const [draft, setDraft] = useState('');
  const [org, setOrg] = useState('');
  const [repos, setRepos] = useState<RepoRef[]>([]);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  // Null until the current query has been answered.
  const [found, setFound] = useState<RepoRef[] | null>(null);
  // Set once the user ticks a box, so a list arriving late does not undo it.
  const touched = useRef(false);
  const [reviewers, setReviewers] = useState<SetupReviewers | null>(null);
  // Only what the user picked; anything else follows the server's suggestion for the repositories.
  const [picked, setPicked] = useState<Partial<Record<ReviewerSlotKey, string>>>({});
  const [failure, setFailure] = useState<Failure | null>(null);
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState({ repos: 0, search: 0, reviewers: 0 });
  const again = (what: 'repos' | 'search' | 'reviewers') => {
    setFailure(null);
    setAttempt((now) => ({ ...now, [what]: now[what] + 1 }));
  };
  const solved = (source: Source) => setFailure((now) => (now?.source === source ? null : now));

  const loadState = useCallback(() => {
    setFailure(null);
    setState(null);
    api.state().then(
      (next) => {
        setState(next);
        const first = next.current?.org ?? next.orgs[0] ?? '';
        setDraft(first);
        setOrg(first);
      },
      (error) => setFailure({ source: 'state', message: messageOf(error), retry: loadState }),
    );
  }, [api]);
  useEffect(loadState, [loadState]);

  const loggedIn = state?.auth.ok === true;

  useEffect(() => {
    touched.current = false;
    setRepos([]);
    setSelected([]);
    setPicked({});
    setLoading(false);
    setFailure(null);
  }, [org]);

  useEffect(() => {
    if (!loggedIn || !org) return;
    let active = true;
    setLoading(true);
    api.repos(org).then(
      (next) => {
        if (!active) return;
        setLoading(false);
        solved('repos');
        setRepos(next.repos);
        if (!touched.current) setSelected(next.preselected);
      },
      (error) => {
        if (!active) return;
        setLoading(false);
        setFailure({ source: 'repos', message: messageOf(error), retry: () => again('repos') });
      },
    );
    return () => { active = false; };
  }, [api, org, loggedIn, attempt.repos]);

  useEffect(() => {
    setFound(null);
    if (!loggedIn || !org || !query.trim()) return;
    let active = true;
    const timer = setTimeout(() => {
      api.repos(org, query.trim()).then(
        (next) => {
          if (!active) return;
          solved('search');
          setFound(next.repos);
        },
        (error) => active && setFailure({ source: 'search', message: messageOf(error), retry: () => again('search') }),
      );
    }, DEBOUNCE_MS);
    return () => { active = false; clearTimeout(timer); };
  }, [api, org, query, loggedIn, attempt.search]);

  const selection = selected.join(',');
  useEffect(() => {
    setReviewers(null);
    if (!loggedIn || !org || !selection) return;
    let active = true;
    const timer = setTimeout(() => {
      api.reviewers(org, selection.split(',')).then(
        (next) => {
          if (!active) return;
          solved('reviewers');
          setReviewers(next);
        },
        (error) => active && setFailure({ source: 'reviewers', message: messageOf(error), retry: () => again('reviewers') }),
      );
    }, DEBOUNCE_MS);
    return () => { active = false; clearTimeout(timer); };
  }, [api, org, selection, loggedIn, attempt.reviewers]);

  const nameIn = (slot: ReviewerSlotKey) => picked[slot] ?? reviewers?.selected[slot]?.name ?? '';
  const toolsIn = (slot: ReviewerSlotKey) => {
    const tools = [...(reviewers?.options[slot] ?? [])];
    const current = reviewers?.selected[slot];
    if (current && !tools.some((tool) => tool.name === current.name)) tools.push(current);
    return tools;
  };
  const chosen = (): SetupSelection =>
    Object.fromEntries(REVIEWER_SLOTS.flatMap((slot) => {
      const tool = toolsIn(slot).find((candidate) => candidate.name === nameIn(slot));
      return tool ? [[slot, tool]] : [];
    }));

  // A retry must send what is on screen at the click, not at the failure.
  const latestSave = useRef<() => Promise<void>>(async () => undefined);
  const save = async () => {
    setSaving(true);
    setFailure(null);
    try {
      await api.save({ org, repos: selected, reviewers: chosen() });
      onDone();
    } catch (error) {
      setSaving(false);
      setFailure({ source: 'save', message: messageOf(error), retry: () => void latestSave.current() });
    }
  };
  latestSave.current = save;
  const cancel = () => void api.cancel().then(onDone, (error) => setFailure({ source: 'cancel', message: messageOf(error), retry: cancel }));

  // A search hit that is already listed would otherwise appear twice.
  const listed = [...repos, ...selected.filter((name) => !repos.some((repo) => repo.name === name)).map((name) => ({ name }) as RepoRef)];
  const candidates = [...listed, ...(found ?? []).filter((repo) => !listed.some((known) => known.name === repo.name))];
  const full = selected.length >= MAX_REPOS;
  const toggle = (name: string) => {
    touched.current = true;
    setSelected((now) => (now.includes(name) ? now.filter((repo) => repo !== name) : [...now, name]));
  };
  const searching = !!query.trim() && found === null && failure?.source !== 'search';
  const orgs = state && state.orgs.length > 0 ? [...new Set([...state.orgs, ...(state.current ? [state.current.org] : [])])] : [];

  return (
    <div className="app setup">
      <div className="modal setup-card" aria-labelledby="setup-title">
        <div className="modal-head">
          <h3 id="setup-title">Set up Pearspective</h3>
          <span className="grow" />
          {state?.auth.ok && <span className="muted small">GitHub: logged in as {state.auth.login}</span>}
        </div>
        {!state && !failure && <p className="loading">Loading…</p>}
        {state && !state.auth.ok && (
          <div role="alert" className="banner sev-red setup-problem">
            <span className="grow">{state.auth.message}</span>
            <button type="button" className="btn" onClick={loadState}>Try again</button>
          </div>
        )}
        {loggedIn && (
          <div className="settings-panel">
            <label className="setup-field">
              <span>Organisation</span>
              {orgs.length > 0 ? (
                <select aria-label="Organisation" value={org} onChange={(event) => setOrg(event.target.value)}>
                  {orgs.map((name) => <option key={name} value={name}>{name}</option>)}
                </select>
              ) : (
                <input
                  aria-label="Organisation"
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  // Waiting for a finished name keeps each keystroke from querying GitHub.
                  onBlur={() => setOrg(draft.trim())}
                  onKeyDown={(event) => { if (event.key === 'Enter') setOrg(draft.trim()); }}
                />
              )}
            </label>
            <div className="settings-intro">
              <span>Repositories</span>
              <span className="muted small">{selected.length} of {MAX_REPOS} selected</span>
            </div>
            <div className="setup-search">
              <label className="search">
                <span className="sr-only">Search repositories</span>
                <input type="search" aria-label="Search repositories" placeholder="Search the organisation" value={query} onChange={(event) => setQuery(event.target.value)} />
              </label>
            </div>
            <div className="settings-list setup-repos">
              {loading && <span className="muted">Loading repositories…</span>}
              {searching && <span className="muted">Searching…</span>}
              {found?.length === 0 && <span className="muted">No repositories match “{query.trim()}”.</span>}
              {candidates.map((repo) => {
                const checked = selected.includes(repo.name);
                return (
                  <label key={repo.name}>
                    <input type="checkbox" checked={checked} disabled={!checked && full} onChange={() => toggle(repo.name)} />
                    <span>{repo.name}</span>{' '}
                    {repo.openCount !== undefined && <span className="muted small">{repo.openCount} open</span>}
                  </label>
                );
              })}
            </div>
            {REVIEWER_SLOTS.map((slot) => (
              <label key={slot} className="setup-field">
                <span>{SLOT_LABEL[slot]}</span>
                <select aria-label={SLOT_LABEL[slot]} value={nameIn(slot)} disabled={!reviewers} onChange={(event) => setPicked((now) => ({ ...now, [slot]: event.target.value }))}>
                  <option value="">None</option>
                  {toolsIn(slot).map((tool) => <option key={tool.name} value={tool.name}>{tool.name}</option>)}
                </select>
              </label>
            ))}
          </div>
        )}
        {failure && (
          <div role="alert" className="banner sev-red setup-problem">
            <span className="grow">{failure.message}</span>
            <button type="button" className="btn" onClick={failure.retry}>Try again</button>
          </div>
        )}
        <div className="modal-head setup-foot">
          {canCancel && <button type="button" className="btn" disabled={saving} onClick={cancel}>Cancel</button>}
          {/* Saving before the reviewers arrive would clear them. */}
          <button type="button" className="btn" disabled={saving || !loggedIn || selected.length === 0 || !reviewers} onClick={() => void save()}>Open board</button>
        </div>
      </div>
    </div>
  );
}
