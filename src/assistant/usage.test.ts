import { formatDollars, parseDollars, parseLimits, percentUsed, resetDay } from './usage';

jest.mock('@grafana/runtime', () => ({ getBackendSrv: jest.fn() }));

describe('usage limits', () => {
  it('reads amounts as admins type them', () => {
    expect(parseDollars('')).toBeNull();
    expect(parseDollars(' $2.50 ')).toBe(2.5);
    expect(parseDollars('0')).toBe(0);
    expect(parseDollars('.5')).toBe(0.5);
    for (const bad of ['-1', 'five', '1,000', '1e9', '5 dollars']) {
      expect(parseDollars(bad)).toBeNaN();
    }
  });

  it('tells no limit from a limit of zero', () => {
    const l = parseLimits({ default: 0, users: [{ uid: 'u1', login: 'ann', limit: null }, { limit: 3 }] });
    expect(l).toEqual({ default: 0, users: [{ uid: 'u1', login: 'ann', limit: null }] });
    expect(parseLimits(undefined)).toEqual({ default: null, users: [] });
  });

  it('shows amounts, never a full bar before the limit is reached', () => {
    expect(formatDollars(0.004)).toBe('<$0.01');
    expect(formatDollars(0)).toBe('$0.00');
    expect(percentUsed(4.999, 5)).toBe(99);
    expect(percentUsed(5, 5)).toBe(100);
    expect(percentUsed(0, 0)).toBe(100);
    expect(resetDay('2027-01-01T00:00:00Z')).toBe('January 1');
  });
});
