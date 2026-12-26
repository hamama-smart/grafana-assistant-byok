// Monthly usage and its limits. The backend counts and enforces them; this
// only shows them and lets admins change them.

import { getBackendSrv } from '@grafana/runtime';
import { PLUGIN_ID } from '../constants';
import { updateSettings } from './settings';

export interface Usage {
  cost: number;
  tokens: number;
  requests: number;
}

/** A user's own usage this month. */
export interface OwnUsage {
  /** In dollars; null = no limit; 0 = no access. */
  limit: number | null;
  /** Dollars used so far. */
  used: number;
  usage: Usage;
  resetsAt: string;
}

export interface UserUsage extends Usage {
  uid: string;
  login: string;
}

/** Everyone's usage this month (admins only). */
export interface AllUsage {
  resetsAt: string;
  users: UserUsage[];
  /** Why usage isn't being saved, if it isn't. */
  notSaved: string;
  /** Recommended models nobody knows the price of: users with a limit can't use them. */
  unpriced: string[];
  /** Grafana doesn't say who users are, so they are told apart by login. */
  noIDs?: boolean;
}

export interface UserLimit {
  uid: string;
  login: string;
  limit: number | null;
}

/** Monthly limits in dollars. */
export interface Limits {
  /** For everyone without a limit of their own; null = no limit. */
  default: number | null;
  users: UserLimit[];
}

const RESOURCES = `/api/plugins/${PLUGIN_ID}/resources`;
const quiet = { showErrorAlert: false };

export async function fetchOwnUsage(): Promise<OwnUsage | null> {
  const u = await getBackendSrv().get(`${RESOURCES}/usage`, undefined, undefined, quiet);
  return typeof u?.used === 'number' ? u : null;
}

export async function fetchAllUsage(): Promise<AllUsage | null> {
  const u = await getBackendSrv().get(`${RESOURCES}/usage/all`, undefined, undefined, quiet);
  return Array.isArray(u?.users) ? u : null;
}

/** The entry for the same user: by permanent ID, or by login where one has no ID. */
export function sameUser(a: { uid: string; login: string }, b: { uid: string; login: string }): boolean {
  return a.uid && b.uid ? a.uid === b.uid : a.login === b.login;
}

/** Applies what an admin changed (`before` to `after`) to the limits as they are now. */
export function mergeLimits(before: Limits, after: Limits, now: Limits): Limits {
  const users = [...now.users];
  for (const u of [...before.users, ...after.users]) {
    const old = before.users.find((x) => sameUser(x, u));
    const edited = after.users.find((x) => sameUser(x, u));
    if (old && edited && old.limit === edited.limit) {
      continue;
    }
    const i = users.findIndex((x) => sameUser(x, u));
    users.splice(i === -1 ? users.length : i, i === -1 ? 0 : 1, ...(edited ? [edited] : []));
  }
  return { default: after.default === before.default ? now.default : after.default, users };
}

/**
 * Saves what an admin changed, and returns all limits as they are then. Another
 * admin may have changed other limits since the page was opened.
 */
export async function saveLimits(before: Limits, after: Limits): Promise<Limits> {
  let limits = after;
  await updateSettings((current) => {
    limits = mergeLimits(before, after, parseLimits(current.jsonData?.limits));
    return { jsonData: { limits } };
  });
  return limits;
}

const amount = (v: unknown): number | null => (typeof v === 'number' && v >= 0 ? v : null);

/** Reads the limits from the plugin's settings. */
export function parseLimits(raw: unknown): Limits {
  const l = (raw ?? {}) as Partial<Limits>;
  return {
    default: amount(l.default),
    users: (Array.isArray(l.users) ? l.users : [])
      .filter((u) => u?.uid || u?.login)
      .map((u) => ({ uid: u.uid ?? '', login: u.login ?? '', limit: amount(u.limit) })),
  };
}

export function formatDollars(v: number): string {
  return v > 0 && v < 0.01 ? '<$0.01' : `$${v.toFixed(2)}`;
}

/** An amount typed by an admin ("5", "$2.50"); null when empty, NaN when it isn't one. */
export function parseDollars(text: string): number | null {
  const t = text.trim();
  if (!t) {
    return null;
  }
  return /^\$?\s*(\d+(\.\d*)?|\.\d+)$/.test(t) ? parseFloat(t.replace(/^\$\s*/, '')) : NaN;
}

/** The day limits start over, "January 1". They do so at midnight UTC. */
export function resetDay(resetsAt: string): string {
  return new Date(resetsAt).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });
}

/** Share of the limit used, in whole percent; 100 only once it's reached. */
export function percentUsed(used: number, limit: number): number {
  return used >= limit ? 100 : Math.floor((used / limit) * 100);
}
