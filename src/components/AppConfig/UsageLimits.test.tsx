import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { UsageLimits } from './UsageLimits';

const get = jest.fn();
const post = jest.fn();
jest.mock('@grafana/runtime', () => ({
  getBackendSrv: () => ({ get: (...a: unknown[]) => get(...a), post: (...a: unknown[]) => post(...a) }),
}));

let usage: object;
let stored: object | undefined;

async function show(saved?: object) {
  stored = saved;
  render(<UsageLimits saved={saved} />);
  await screen.findByText(/Everyone this month/);
}
const row = (login: string) => screen.getByText(login).closest('tr')!;
const pick = (login: string, kind: string) => fireEvent.click(within(row(login)).getByLabelText(kind));
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const saveButton = () => screen.getByRole('button', { name: 'Save limits' });
const savedLimits = () => post.mock.calls[0]?.[1].jsonData.limits;

describe('usage limits', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    usage = {
      resetsAt: '2027-01-01T00:00:00Z',
      notSaved: '',
      unpriced: [],
      users: [
        { uid: 'u1', login: 'ann', cost: 4.5, tokens: 90000, requests: 12 },
        { uid: 'u2', login: 'bob-renamed', cost: 0.2, tokens: 4000, requests: 2 },
      ],
    };
    get.mockImplementation(async (url: string) =>
      url.endsWith('/usage/all')
        ? usage
        : { enabled: true, pinned: true, jsonData: { providerUrl: 'https://x', orgRules: ['r'], limits: stored } }
    );
    post.mockResolvedValue({});
  });

  it('saves a default and a limit per user, and keeps the other settings', async () => {
    await show();
    expect(saveButton()).toBeDisabled();
    type('Default monthly limit per user', '5');
    pick('ann', 'Custom');
    type('Monthly limit for ann', '20');
    pick('bob-renamed', 'No limit');
    fireEvent.click(saveButton());
    await screen.findByText('Limits saved');
    expect(post.mock.calls[0][1]).toEqual({
      enabled: true,
      pinned: true,
      jsonData: {
        providerUrl: 'https://x',
        orgRules: ['r'],
        limits: {
          default: 5,
          users: [
            { uid: 'u1', login: 'ann', limit: 20 },
            { uid: 'u2', login: 'bob-renamed', limit: null },
          ],
        },
      },
    });
    expect(saveButton()).toBeDisabled();
  });

  it('shows a renamed user once, with their limit, and can put them back on the default', async () => {
    await show({ default: 5, users: [{ uid: 'u2', login: 'bob', limit: 1 }] });
    expect(screen.queryByText('bob')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Monthly limit for bob-renamed')).toHaveValue('1');
    expect(screen.getByLabelText('Limit used by ann')).toHaveAttribute('aria-valuenow', '90');
    expect(screen.getByLabelText('Limit used by bob-renamed')).toHaveAttribute('aria-valuenow', '20');
    pick('bob-renamed', 'Default');
    fireEvent.click(saveButton());
    await waitFor(() => expect(savedLimits()).toEqual({ default: 5, users: [] }));
  });

  it.each([
    ['an unreadable default', () => type('Default monthly limit per user', 'five'), /the default limit/],
    ['an empty custom limit', () => pick('ann', 'Custom'), /amount for ann/],
  ])('does not save %s', async (_name, edit, message) => {
    await show();
    edit();
    fireEvent.click(saveButton());
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });

  it('keeps what another admin changed meanwhile, and shows it', async () => {
    await show({ default: 5, users: [] });
    stored = { default: 5, users: [{ uid: 'u2', login: 'bob', limit: 1 }] };
    pick('ann', 'No limit');
    fireEvent.click(saveButton());
    expect(screen.getByLabelText('Default monthly limit per user')).toBeDisabled();
    await screen.findByText('Limits saved');
    expect(savedLimits().users).toEqual([
      { uid: 'u2', login: 'bob', limit: 1 },
      { uid: 'u1', login: 'ann', limit: null },
    ]);
    expect(screen.getByLabelText('Monthly limit for bob-renamed')).toHaveValue('1');
  });

  it('warns about models without a price and unsaved usage', async () => {
    usage = { ...usage, unpriced: ['Local Llama'], notSaved: 'No service account.', noIDs: true };
    await show({ default: 5, users: [] });
    expect(screen.getByText(/can’t use Local Llama/)).toBeInTheDocument();
    expect(screen.getByText(/No service account\./)).toBeInTheDocument();
    expect(screen.getByText('Users can get around their limit')).toBeInTheDocument();
  });
});
