import { RetryInfo, LOST_CONNECTION, streamCompletion } from './backendClient';

const refresh = jest.fn();
jest.mock('@grafana/runtime', () => {
  const { of } = jest.requireActual('rxjs');
  return {
    config: { appSubUrl: '' },
    getBackendSrv: () => ({ fetch: (o: unknown) => (refresh(o), of({ data: {} })) }),
  };
});

const reply = (parts: string[], fail = false) => {
  const enc = new TextEncoder();
  const queue = [...parts];
  return {
    ok: true,
    status: 200,
    body: {
      getReader: () => ({
        read: async () => {
          if (queue.length) {
            return { done: false, value: enc.encode(queue.shift()) };
          }
          if (fail) {
            throw new TypeError('network error');
          }
          return { done: true, value: undefined };
        },
      }),
    },
  };
};
const failure = (status: number, body: unknown) => ({ ok: false, status, body: {}, json: async () => body });
const delta = (content: string, finish?: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: finish ?? null }] })}\n\n`;

describe('streamCompletion', () => {
  const fetchMock = jest.fn();
  const run = (onRetry?: (i: RetryInfo | null) => void, signal = new AbortController().signal) =>
    streamCompletion({ messages: [] }, () => {}, signal, onRetry);
  beforeEach(() => {
    fetchMock.mockReset();
    refresh.mockReset();
    global.fetch = fetchMock as never;
    // Retries wait a second or more; here they don't.
    jest.spyOn(global, 'setTimeout').mockImplementation(((f: () => void) => (queueMicrotask(f), 0)) as never);
  });
  afterEach(() => jest.restoreAllMocks());

  it('returns the whole answer, also when the last event has no blank line after it', async () => {
    fetchMock.mockResolvedValue(reply([delta('Hel'), delta('lo', 'stop').trimEnd()]));
    await expect(run()).resolves.toMatchObject({ content: 'Hello', finishReason: 'stop' });
  });

  it.each([
    ['ends early', false],
    ['breaks off', true],
  ])('does not take an answer that %s for a finished one', async (_, fail) => {
    fetchMock.mockResolvedValue(reply([delta('Hel')], fail));
    await expect(run()).rejects.toThrow(LOST_CONNECTION);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('asks a busy provider again and says so, waiting as long as it asks for', async () => {
    fetchMock
      .mockResolvedValueOnce(failure(502, { error: 'Rate limited (429)', status: 429, retryAfter: 7 }))
      .mockResolvedValueOnce(reply([delta('ok', 'stop')]));
    const notices: Array<RetryInfo | null> = [];
    await expect(run((n) => notices.push(n))).resolves.toMatchObject({ content: 'ok' });
    expect(notices[0]).toMatchObject({ attempt: 1, delayMs: 7000 });
    expect(notices.at(-1)).toBeNull();
  });

  it('gives up after four attempts, and at once when trying again is useless', async () => {
    fetchMock.mockResolvedValue(failure(502, { error: 'Overloaded', status: 503 }));
    await expect(run()).rejects.toThrow('Overloaded');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(failure(502, { error: 'Wrong API key', status: 401 }));
    await expect(run()).rejects.toThrow('Wrong API key');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("renews Grafana's session once after a 401", async () => {
    fetchMock.mockResolvedValueOnce(failure(401, {})).mockResolvedValueOnce(reply([delta('ok', 'stop')]));
    await expect(run()).resolves.toMatchObject({ content: 'ok' });
    expect(refresh).toHaveBeenCalledTimes(1);
    fetchMock.mockResolvedValue(failure(401, {}));
    await expect(run()).rejects.toThrow(/session has expired/);
  });
});
