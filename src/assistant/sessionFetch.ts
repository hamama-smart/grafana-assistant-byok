import { getBackendSrv } from '@grafana/runtime';
import { lastValueFrom } from 'rxjs';

/**
 * fetch() for Grafana's own addresses, for what getBackendSrv() can't do
 * (streams, MCP). Grafana's session token is renewed by getBackendSrv() when a
 * request is refused, so after a 401 one goes through it and ours is repeated once.
 */
export async function sessionFetch(url: string | URL, init?: RequestInit): Promise<Response> {
  const res = await fetch(url, init);
  if (res.status !== 401 || init?.signal?.aborted) {
    return res;
  }
  try {
    await lastValueFrom(getBackendSrv().fetch({ url: '/api/user', showErrorAlert: false }));
  } catch {
    return res;
  }
  return fetch(url, init);
}
