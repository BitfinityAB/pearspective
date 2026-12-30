import type { ReviewerSlot, ReviewerSlotKey } from './reviewers';
import type { RepoRef } from './types';

export type SetupAuth = { ok: true; login: string } | { ok: false; reason: 'missing-cli' | 'auth' | 'scope' | 'failed'; message: string };
export type SetupReviewer = ReviewerSlot;
export type SetupSelection = Partial<Record<ReviewerSlotKey, SetupReviewer>>;
export interface SetupState { auth: SetupAuth; orgs: string[]; current: { org: string; repos: string[]; reviewers: SetupSelection } | null }
export interface SetupRepos { repos: RepoRef[]; preselected: string[] }
export interface SetupReviewers { options: Record<ReviewerSlotKey, SetupReviewer[]>; selected: SetupSelection }
export interface SetupChoice { org: string; repos: string[]; reviewers: SetupSelection }
