import { updateSettings } from './settings';

let stored: Record<string, unknown>;
let slow = 0;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const post = jest.fn(async (_url: string, body: { jsonData: Record<string, unknown> }) => {
  await wait(slow);
  stored = body.jsonData;
});
jest.mock('@grafana/runtime', () => ({
  getBackendSrv: () => ({
    get: async () => ({ enabled: true, pinned: false, jsonData: { ...stored } }),
    post: (url: string, body: never) => post(url, body),
  }),
}));

describe('plugin settings', () => {
  beforeEach(() => {
    stored = { a: 1, b: 1 };
    slow = 20;
    post.mockClear();
  });

  it('saves one change after another, so none undoes the other', async () => {
    await Promise.all([updateSettings(() => ({ jsonData: { a: 2 } })), updateSettings(() => ({ jsonData: { b: 2 } }))]);
    expect(stored).toEqual({ a: 2, b: 2 });
    expect(post.mock.calls[0][1]).toEqual({ enabled: true, pinned: false, jsonData: { a: 2, b: 1 } });
  });

  it('saves nothing when a change is refused, and goes on with the next', async () => {
    const refused = updateSettings(() => {
      throw new Error('no');
    });
    const next = updateSettings(() => ({ jsonData: { b: 3 } }));
    await expect(refused).rejects.toThrow('no');
    await next;
    expect(post).toHaveBeenCalledTimes(1);
    expect(stored).toEqual({ a: 1, b: 3 });
  });
});
