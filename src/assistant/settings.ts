// The plugin's settings, which admins change from several places: the
// configuration page (models, limits, rules) and the chat's rules panel.

import { getBackendSrv } from '@grafana/runtime';
import { PLUGIN_ID } from '../constants';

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

let last: Promise<unknown> = Promise.resolve();

/**
 * Changes some of the settings and keeps the rest. Grafana saves them all
 * together, so changes are made one after another, each on the current ones.
 * `change` can throw to save nothing.
 */
export function updateSettings(change: (current: PluginSettings) => SettingsChange): Promise<void> {
  const run = async () => {
    const current = await readSettings();
    const { jsonData, secureJsonData } = change(current);
    await getBackendSrv().post(
      URL,
      {
        enabled: current.enabled ?? true,
        pinned: current.pinned ?? true,
        jsonData: { ...(current.jsonData ?? {}), ...jsonData },
        ...(secureJsonData ? { secureJsonData } : {}),
      },
      quiet
    );
  };
  const mine = last.then(run);
  last = mine.catch(() => {});
  return mine;
}
