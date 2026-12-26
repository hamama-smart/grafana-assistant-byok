/** What went wrong, for the user. Grafana rejects failed requests with plain objects, not Errors. */
export function errorText(e: unknown): string {
  const data = (e as { data?: { error?: string; message?: string } })?.data;
  if (data?.error ?? data?.message) {
    return (data.error ?? data.message)!;
  }
  const { message, statusText } = (e ?? {}) as { message?: string; statusText?: string };
  return message || statusText || (typeof e === 'string' ? e : 'Grafana did not say why.');
}
