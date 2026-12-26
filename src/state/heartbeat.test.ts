import { beat, isRunning } from './heartbeat';

describe('heartbeat', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    localStorage.clear();
  });
  afterEach(() => jest.useRealTimers());

  it('marks a conversation while it is answered', () => {
    const stop = beat(() => 'c1');
    expect(isRunning('c1')).toBe(true);
    jest.advanceTimersByTime(10 * 60000);
    expect(isRunning('c1')).toBe(true);
    stop();
    expect(isRunning('c1')).toBe(false);
  });

  it('follows a conversation that gets a new id, and forgets a crashed tab', () => {
    let id = 'c1';
    beat(() => id);
    id = 'c2';
    jest.advanceTimersByTime(5000);
    expect([isRunning('c1'), isRunning('c2')]).toEqual([false, true]);
    jest.clearAllTimers();
    jest.setSystemTime(Date.now() + 2 * 60000);
    expect(isRunning('c2')).toBe(false);
  });

  it('is cleared when the page goes away', () => {
    beat(() => 'c1');
    window.dispatchEvent(new Event('pagehide'));
    expect(isRunning('c1')).toBe(false);
  });
});
