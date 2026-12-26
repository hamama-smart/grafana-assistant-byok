// The plugin's settings, which admins change from several places: the
// configuration page (models, limits, rules) and the chat's rules panel.

import { getBackendSrv } from '@grafana/runtime';
import { PLUGIN_ID } from '../constants';
import { Rule, cleanRules, parseRules } from './rules';

export interface PluginSettings {
  enabled?: boolean;
  pinned?: boolean;
  jsonData?: Record<string, unknown>;
  secureJsonFields?: Record<string, boolean>;
}

export interface SettingsChange {
  jsonData: Record<string, unknown>;
  secureJsonData?: Record<string, string>;
}

const URL = `/api/plugins/${PLUGIN_ID}/settings`;
const quiet = { showErrorAlert: false };

/** The settings as they are now. Grafana's `plugin.meta` can be from before the last save. */
export async function readSettings(): Promise<PluginSettings> {
  return (await getBackendSrv().get(URL, undefined, undefined, quiet)) ?? {};
}

/** Whether two settings are the same, whatever the order of their fields. */
export function sameValue(a: unknown, b: unknown): boolean {
  const text = (v: unknown) =>
    JSON.stringify(v, (_k, x) =>
      x && typeof x === 'object' && !Array.isArray(x)
        ? Object.fromEntries(Object.entries(x).sort(([p], [q]) => (p < q ? -1 : 1)))
        : x
    );
  return text(a) === text(b);
}

/** Refuses a change to something that is no longer as the admin saw it. */
export function checkUnchanged(now: unknown, seen: unknown, what: string): void {
  if (!sameValue(now, seen)) {
    throw new Error(`Someone else changed the ${what} meanwhile. Reload the page to see the change, then edit again.`);
  }
}

/** Saves the organization rules; `seen` are the ones the admin edited. */
export async function saveOrgRules(rules: Rule[], seen: Rule[]): Promise<void> {
  await updateSettings((current) => {
    checkRules(current, seen);
    return { jsonData: { orgRules: rules } };
  });
}

export function checkRules(current: PluginSettings, seen: Rule[]): void {
  // Rules from old versions have no IDs of their own.
  const plain = (rules: Rule[]) => cleanRules(rules).map(({ text, enabled }) => ({ text, enabled }));
  checkUnchanged(plain(parseRules(current.jsonData?.orgRules)), plain(seen), 'organization rules');
}

let last: Promise<unknown> = Promise.resolve();

/**
 * Changes some of the settings and keeps the rest. Grafana saves them all
 * together, so changes are made one after another, each on the current ones.
 * `change` can throw to save nothing. Returns the settings as saved.
 */
export function updateSettings(change: (current: PluginSettings) => SettingsChange): Promise<Record<string, unknown>> {
  const run = async () => {
    const current = await readSettings();
    const { jsonData: changed, secureJsonData } = change(current);
    const jsonData = { ...(current.jsonData ?? {}), ...changed };
    await getBackendSrv().post(
      URL,
      {
        enabled: current.enabled ?? true,
        pinned: current.pinned ?? true,
        jsonData,
        ...(secureJsonData ? { secureJsonData } : {}),
      },
      quiet
    );
    return jsonData;
  };
  const mine = last.then(run);
  last = mine.catch(() => {});
  return mine;
}
