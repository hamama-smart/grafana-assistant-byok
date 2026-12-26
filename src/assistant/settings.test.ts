import { sameValue, saveOrgRules, updateSettings } from './settings';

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

  it('does not overwrite rules that someone else changed', async () => {
    const rule = (text: string, id = text) => ({ id, text, enabled: true });
    stored = { orgRules: 'Use Celsius' };
    await saveOrgRules([rule('a')], [rule('Use Celsius', 'legacy-0')]);
    expect(stored.orgRules).toEqual([rule('a')]);
    await expect(saveOrgRules([rule('b')], [rule('Use Celsius')])).rejects.toThrow(/Someone else changed the org/);
    expect(stored.orgRules).toEqual([rule('a')]);
  });

  it('compares values, not the order of fields', () => {
    expect(sameValue([{ a: 1, b: { c: 1, d: 2 } }], [{ b: { d: 2, c: 1 }, a: 1, x: undefined }])).toBe(true);
    expect(sameValue([1, 2], [2, 1])).toBe(false);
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
