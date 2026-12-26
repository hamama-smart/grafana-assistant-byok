import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import AppConfig, { AppConfigProps } from './AppConfig';
import { resetAssistantCaches } from '../chat/useAssistant';

const post = jest.fn();
const get = jest.fn();
jest.mock('@grafana/runtime', () => ({
  getBackendSrv: () => ({ get: (...a: unknown[]) => get(...a), post: (...a: unknown[]) => post(...a) }),
}));
jest.mock('../chat/useAssistant', () => ({ resetAssistantCaches: jest.fn() }));

let stored: object;
const URL_A = 'https://a.example/v1';
const offered = [
  { id: 'x/big', name: 'Big', vision: true, reasoning: true },
  { id: 'x/big-mini', name: 'Big Mini', vision: false, reasoning: true },
];

async function show(models = [{ id: 'one', label: 'One', reasoning: false }] as object[]) {
  stored = { enabled: true, jsonData: { providerUrl: URL_A, models }, secureJsonFields: { apiKey: true } };
  // What Grafana hands over can be from before the last save.
  const meta = { enabled: true, jsonData: { providerUrl: 'https://old.example/v1' } };
  render(<AppConfig {...({ plugin: { meta }, query: {} } as unknown as AppConfigProps)} />);
  await waitFor(() => expect(post).toHaveBeenCalled());
  post.mockClear();
}
const settings = () => post.mock.calls.find(([url]) => String(url).endsWith('/settings'))?.[1];
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
const contexts = () => screen.getAllByPlaceholderText(/^auto/) as HTMLInputElement[];
const type = (el: HTMLElement, value: string) => {
  fireEvent.change(el, { target: { value } });
  fireEvent.blur(el);
};

describe('configuration page', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    get.mockImplementation(async (url: string) => (url.endsWith('/settings') ? stored : {}));
    post.mockResolvedValue({ models: offered });
  });

  it('lets the assistant read the settings again after a save', async () => {
    await show();
    save();
    await screen.findByText('Saved');
    expect(resetAssistantCaches).toHaveBeenCalled();
    expect(settings().secureJsonData).toBeUndefined();
    expect(settings().jsonData.models).toEqual([{ id: 'one', label: 'One', reasoning: false }]);
  });

  it('removes a key that was reset and left empty', async () => {
    await show();
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    save();
    await screen.findByText(/API key was removed/);
    expect(settings().secureJsonData).toEqual({ apiKey: '' });
  });

  it('does not send a saved key to another server', async () => {
    await show();
    fireEvent.change(screen.getByDisplayValue(URL_A), { target: { value: 'https://b.example/v1' } });
    save();
    await screen.findByText(/saved API key is for a\.example/);
    expect(settings()).toBeUndefined();
  });

  it('keeps each model’s context size when another one is removed', async () => {
    await show([
      { id: 'one', label: 'One', reasoning: false, contextLength: 64000 },
      { id: 'two', label: 'Two', reasoning: false, contextLength: 131072 },
    ]);
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove model' })[0]);
    expect(contexts()[0].value).toBe('131072');
    fireEvent.blur(contexts()[0]);
    save();
    await screen.findByText('Saved');
    expect(settings().jsonData.models).toEqual([{ id: 'two', label: 'Two', reasoning: false, contextLength: 131072 }]);
  });

  it('asks for the price of models the provider lists without one', async () => {
    post.mockResolvedValue({ models: [{ id: 'one', vision: false, reasoning: false }] });
    await show([{ id: 'one', label: 'One', reasoning: false }]);
    type(await screen.findByLabelText('Input price of One'), '0.25');
    save();
    await screen.findByText(/input and output prices of One/);
    expect(settings()).toBeUndefined();
    type(screen.getByLabelText('Output price of One'), '1');
    type(screen.getByLabelText('Cached input price of One'), '0.1');
    save();
    await screen.findByText('Saved');
    expect(settings().jsonData.models[0]).toMatchObject({
      promptPrice: 0.25,
      completionPrice: 1,
      cachedPrice: 0.1,
    });
  });

  it('asks for prices also when the provider has no list of models', async () => {
    post.mockResolvedValue({ modelsError: 'GET /models returned 404' });
    await show();
    expect(await screen.findByLabelText('Input price of One')).toBeInTheDocument();
  });

  it('leaves alone what another admin changed, and shows it', async () => {
    await show();
    const jsonData = {
      providerUrl: 'https://new.example/v1',
      models: [
        { id: 'one', label: 'One', reasoning: false, promptPrice: 1, completionPrice: 2 },
        { id: 'two', label: 'Two', reasoning: true },
      ],
      defaultModel: 'two',
      defaultEffort: 'high',
      orgRules: [{ id: 'a', text: 'Use Celsius', enabled: true }],
    };
    stored = { ...stored, jsonData };
    save();
    await screen.findByText('Saved');
    // Nor does what the page suggested for the unset default model and effort replace it.
    expect(settings().jsonData).toEqual(jsonData);
    expect(screen.getByDisplayValue('https://new.example/v1')).toBeInTheDocument();
    expect(screen.getByDisplayValue('two')).toBeInTheDocument();
  });

  it.each([
    [
      'models',
      () => type(screen.getByPlaceholderText('Shown in the picker'), 'Mine'),
      /changed the recommended models/,
    ],
    ['server', () => type(screen.getByDisplayValue(URL_A), 'https://a.example/v2'), /changed the API URL/],
  ])('does not overwrite the %s that another admin changed', async (_name, edit, message) => {
    await show();
    stored = { ...stored, jsonData: { providerUrl: 'https://new.example/v1', models: [{ id: 'two', label: 'Two' }] } };
    edit();
    save();
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(settings()).toBeUndefined();
  });

  it('asks the provider and the usage again after a save', async () => {
    await show();
    get.mockClear();
    save();
    await screen.findByText('Saved');
    await waitFor(() => expect(post.mock.calls.map(([url]) => url)).toContainEqual(expect.stringMatching(/check$/)));
    expect(get.mock.calls.map(([url]) => url)).toContainEqual(expect.stringMatching(/usage\/all$/));
  });

  it('says so when the settings can’t be read', async () => {
    get.mockRejectedValue({ data: { message: 'Database is locked' } });
    render(<AppConfig {...({ plugin: { meta: {} }, query: {} } as unknown as AppConfigProps)} />);
    expect(await screen.findByText('Database is locked')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save settings' })).not.toBeInTheDocument();
  });

  it('does not save an unreadable context size', async () => {
    await show();
    type(contexts()[0], 'lots');
    save();
    await screen.findByText(/context size of One is not a number/);
    expect(settings()).toBeUndefined();
    expect(contexts()[0].value).toBe('lots');
    type(contexts()[0], '200k');
    save();
    await screen.findByText('Saved');
    expect(settings().jsonData.models[0].contextLength).toBe(200000);
  });

  it('names a model after its final ID, but keeps a label the admin typed', async () => {
    await show([{ id: '', label: '', reasoning: false }]);
    const id = screen.getByPlaceholderText('provider/model');
    const label = () => (screen.getByPlaceholderText('Shown in the picker') as HTMLInputElement).value;
    fireEvent.change(id, { target: { value: 'x/big' } });
    await waitFor(() => expect(label()).toBe('Big'));
    fireEvent.change(id, { target: { value: 'x/big-m' } });
    fireEvent.change(id, { target: { value: 'x/big-mini' } });
    expect(label()).toBe('Big Mini');
    fireEvent.change(screen.getByPlaceholderText('Shown in the picker'), { target: { value: 'Mine' } });
    fireEvent.change(id, { target: { value: 'x/big' } });
    expect(label()).toBe('Mine');
  });

  it('shows why Grafana refused a save', async () => {
    await show();
    post.mockRejectedValue({ status: 403, statusText: 'Forbidden', data: { message: 'You need more permissions' } });
    save();
    await screen.findByText('You need more permissions');
  });
});
