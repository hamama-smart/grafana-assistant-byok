// Monthly usage and its limits. The backend counts and enforces them; this
// only shows them and lets admins change them.

import { getBackendSrv } from '@grafana/runtime';
import { PLUGIN_ID } from '../constants';
import { formatTokens, parseTokens } from './budget';

export type Unit = 'usd' | 'tokens';

export interface Usage {
  cost: number;
  tokens: number;
  requests: number;
}

/** A user's own usage this month. */
export interface OwnUsage {
  unit: Unit;
  /** null = no limit; 0 = no access. */
  limit: number | null;
  /** Used so far, in `unit`. */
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
  /** The cost of every model is known. */
  costKnown: boolean;
}

export interface UserLimit {
  uid: string;
  login: string;
  limit: number | null;
}

export interface Limits {
  unit: Unit;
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

/** Saves the limits, keeping the plugin's other settings (Grafana lets only admins do it). */
export async function saveLimits(limits: Limits): Promise<void> {
  const url = `/api/plugins/${PLUGIN_ID}/settings`;
  const current = await getBackendSrv().get(url, undefined, undefined, quiet);
  await getBackendSrv().post(
    url,
    { enabled: current.enabled, pinned: current.pinned, jsonData: { ...(current.jsonData ?? {}), limits } },
    quiet
  );
}

const amount = (v: unknown): number | null => (typeof v === 'number' && v >= 0 ? v : null);

/** Reads the limits from the plugin's settings. */
export function parseLimits(raw: unknown): Limits {
  const l = (raw ?? {}) as Partial<Limits>;
  return {
    unit: l.unit === 'tokens' ? 'tokens' : 'usd',
    default: amount(l.default),
    users: (Array.isArray(l.users) ? l.users : [])
      .filter((u) => u?.uid || u?.login)
      .map((u) => ({ uid: u.uid ?? '', login: u.login ?? '', limit: amount(u.limit) })),
  };
}

export function formatAmount(v: number, unit: Unit): string {
  if (unit === 'tokens') {
    return `${formatTokens(v)} tokens`;
  }
  return v > 0 && v < 0.01 ? '<$0.01' : `$${v.toFixed(2)}`;
}

/** An amount as an admin would type it: "2.5", "1M". */
export function amountText(v: number | null, unit: Unit): string {
  const short = v !== null && unit === 'tokens' ? formatTokens(v) : '';
  return v === null ? '' : short && parseTokens(short) === v ? short : String(v);
}

/** A limit typed by an admin ("5", "$2.50", "500k"); null when empty, NaN when it isn't an amount. */
export function parseAmount(text: string, unit: Unit): number | null {
  const t = text.trim();
  if (!t) {
    return null;
  }
  if (unit === 'tokens') {
    return parseTokens(t);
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
