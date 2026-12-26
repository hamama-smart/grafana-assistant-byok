import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { OwnUsage } from '../../assistant/usage';
import { UsageNotice, UsageSummary, limitReached, useOwnUsage } from './OwnUsage';

const get = jest.fn();
jest.mock('@grafana/runtime', () => ({ getBackendSrv: () => ({ get: (...a: unknown[]) => get(...a) }) }));

const usage = (used: number, limit: number | null): OwnUsage => ({
  unit: 'usd',
  limit,
  used,
  usage: { cost: used, tokens: 42000, requests: 3 },
  resetsAt: '2027-01-01T00:00:00Z',
});

describe('the user’s own usage', () => {
  it.each([
    [null, null],
    [usage(100, null), null],
    [usage(3.9, 5), null],
    [usage(4, 5), /You’ve used 80% of your monthly limit \(\$5\.00\)/],
    [usage(5, 5), /reached your monthly limit \(\$5\.00\)\. It starts over on January 1/],
    [usage(0, 0), /hasn’t given you access/],
  ])('%#: speaks up only near the limit', (u, expected) => {
    const { container } = render(<UsageNotice usage={u} onCheck={jest.fn()} />);
    if (expected) {
      expect(container).toHaveTextContent(expected);
    } else {
      expect(container).toBeEmptyDOMElement();
    }
  });

  it('sums up the month', () => {
    const { container } = render(<UsageSummary usage={usage(1.25, 5)} />);
    expect(container).toHaveTextContent('$1.25 of $5.00 · 42k tokens');
  });

  it('is read again after each answer, and on request', async () => {
    jest.useFakeTimers();
    get.mockResolvedValue(usage(1, 5));
    function Probe({ busy }: { busy: boolean }) {
      const { usage: u, reload } = useOwnUsage(busy);
      return <button onClick={reload}>{limitReached(u) ? 'blocked' : `used ${u?.used}`}</button>;
    }
    const { rerender } = render(<Probe busy={false} />);
    await act(() => jest.runAllTimersAsync());
    expect(screen.getByText('used 1')).toBeInTheDocument();
    rerender(<Probe busy={true} />);
    get.mockResolvedValue(usage(5, 5));
    await act(() => jest.runAllTimersAsync());
    expect(get).toHaveBeenCalledTimes(1);
    rerender(<Probe busy={false} />);
    await act(() => jest.runAllTimersAsync());
    expect(screen.getByText('blocked')).toBeInTheDocument();
    get.mockResolvedValue(usage(5, 10));
    fireEvent.click(screen.getByText('blocked'));
    await act(() => jest.runAllTimersAsync());
    expect(screen.getByText('used 5')).toBeInTheDocument();
    jest.useRealTimers();
  });
});
