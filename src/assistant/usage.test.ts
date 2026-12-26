import { amountText, formatAmount, parseAmount, parseLimits, percentUsed, resetDay } from './usage';

jest.mock('@grafana/runtime', () => ({ getBackendSrv: jest.fn() }));

describe('usage limits', () => {
  it('reads amounts as admins type them', () => {
    expect(parseAmount('', 'usd')).toBeNull();
    expect(parseAmount(' $2.50 ', 'usd')).toBe(2.5);
    expect(parseAmount('0', 'usd')).toBe(0);
    expect(parseAmount('.5', 'usd')).toBe(0.5);
    expect(parseAmount('500k', 'tokens')).toBe(500000);
    for (const bad of ['-1', 'five', '1,000', '1e9', '5 dollars']) {
      expect(parseAmount(bad, 'usd')).toBeNaN();
    }
    expect(parseAmount('-5', 'tokens')).toBeNaN();
    expect([1_000_000, 14199, 0, null].map((v) => amountText(v, 'tokens'))).toEqual(['1M', '14199', '0', '']);
    expect(amountText(2.5, 'usd')).toBe('2.5');
  });

  it('tells no limit from a limit of zero', () => {
    const l = parseLimits({ default: 0, users: [{ uid: 'u1', login: 'ann', limit: null }, { limit: 3 }] });
    expect(l).toEqual({ unit: 'usd', default: 0, users: [{ uid: 'u1', login: 'ann', limit: null }] });
    expect(parseLimits(undefined)).toEqual({ unit: 'usd', default: null, users: [] });
  });

  it('shows amounts, never a full bar before the limit is reached', () => {
    expect(formatAmount(0.004, 'usd')).toBe('<$0.01');
    expect(formatAmount(0, 'usd')).toBe('$0.00');
    expect(formatAmount(42000, 'tokens')).toBe('42k tokens');
    expect(percentUsed(4.999, 5)).toBe(99);
    expect(percentUsed(5, 5)).toBe(100);
    expect(percentUsed(0, 0)).toBe(100);
    expect(resetDay('2027-01-01T00:00:00Z')).toBe('January 1');
  });
});
