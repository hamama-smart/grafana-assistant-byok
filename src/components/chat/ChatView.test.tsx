import React from 'react';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { Observable } from 'rxjs';
import { resetChatStore } from '../../state/chatStore';
import { testIds } from '../testIds';
import { ChatView } from './ChatView';
import { resetAssistantCaches, useAssistant } from './useAssistant';

const fetchConfig = jest.fn();
const fetchModels = jest.fn();
const streamCompletion = jest.fn();
const listTools = jest.fn();
const callTool = jest.fn();
// The real hooks return the same object until something changes, so these do too.
const mockFunctions = { functions: [], isLoading: false };
const mockPageContext: unknown[] = [];
const mockMcp = {
  enabled: true,
  client: {
    listTools: (...args: unknown[]) => (listTools as (...a: unknown[]) => unknown)(...args),
    callTool: (...args: unknown[]) => (callTool as (...a: unknown[]) => unknown)(...args),
  },
};
const userStorage = { getItem: jest.fn(async () => null), setItem: jest.fn(async () => {}) };

jest.mock('../../assistant/backendClient', () => ({
  fetchConfig: () => fetchConfig(),
  fetchModels: () => fetchModels(),
  streamCompletion: (...args: unknown[]) => streamCompletion(...args),
}));

jest.mock('../../assistant/mcpClient', () => ({
  useMcpClient: () => mockMcp,
}));

jest.mock('@grafana/llm', () => ({
  mcp: {
    convertToolsToOpenAI: (tools: Array<{ name: string }>) =>
      tools.map((t) => ({ type: 'function', function: { name: t.name } })),
  },
}));

jest.mock('@grafana/assistant', () => ({
  usePageContext: () => mockPageContext,
  useQuestions: () => [{ prompt: 'Why is this panel empty?', title: 'Why is this panel empty?' }],
  usePageComponents: () => ({}),
}));

jest.mock('@grafana/data', () => ({
  ...jest.requireActual('@grafana/data'),
  useRestrictedGrafanaApis: () => ({}),
}));

jest.mock('@grafana/runtime', () => ({
  ...jest.requireActual('@grafana/runtime'),
  config: { bootData: { user: { login: 'alice', name: 'Alice Cohen', orgRole: 'Editor' } }, apps: {} },
  getAppEvents: () => ({ publish: jest.fn() }),
  getBackendSrv: () => ({ get: jest.fn().mockResolvedValue([{ type: 'grafana-postgresql-datasource' }]) }),
  usePluginUserStorage: () => userStorage,
  // The same list every time, as in Grafana: a new one would build the tools again on every render.
  usePluginFunctions: () => mockFunctions,
  locationService: {
    push: jest.fn(),
    getLocation: () => ({ pathname: '/d/u1', search: '' }),
    getLocationObservable: () => new Observable(() => {}),
  },
}));

const config = {
  configured: true,
  models: [
    { id: 'm1', label: 'Model One', reasoning: true },
    { id: 'm2', label: 'Model Two', reasoning: false },
  ],
  defaultModel: 'm1',
  efforts: ['none', 'low', 'medium', 'high'],
  defaultEffort: 'low',
  orgRules: [{ id: 'a', text: 'Use Celsius.', enabled: true }],
  isAdmin: false,
};

describe('ChatView', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    window.localStorage.clear();
    resetChatStore();
    resetAssistantCaches();
    fetchConfig.mockResolvedValue(config);
    fetchModels.mockResolvedValue({ models: [{ id: 'any/other', label: 'Any Other', contextLength: 1000000 }] });
    listTools.mockResolvedValue([{ name: 'query_sql' }, { name: 'query_prometheus' }]);
  });

  it('greets the user with page questions and suggestions', async () => {
    render(<ChatView variant="page" />);
    expect(await screen.findByText('Hi Alice, how can I help?')).toBeInTheDocument();
    expect(screen.getByText('Why is this panel empty?')).toBeInTheDocument();
  });

  it('uses a model beyond the recommended ones, and remembers it', async () => {
    streamCompletion.mockResolvedValue({ content: 'Hi', reasoning: '', toolCalls: [], finishReason: 'stop' });
    render(<ChatView variant="page" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Model: Model One' }));
    fireEvent.click(await screen.findByText('Any Other'));
    expect(await screen.findByRole('button', { name: 'Model: Any Other' })).toBeInTheDocument();
    expect(userStorage.setItem).toHaveBeenCalledWith('preferences', expect.stringContaining('"model":"any/other"'));
    fireEvent.change(screen.getByTestId(testIds.chat.input), { target: { value: 'hello' } });
    fireEvent.click(screen.getByTestId(testIds.chat.send));
    await waitFor(() => expect(streamCompletion).toHaveBeenCalled());
    expect(streamCompletion.mock.calls[0][0].model).toBe('any/other');
  });

  it.each([
    ['any/other', 'Any Other'],
    ['gone/model', 'Model One'],
  ])('starts with the remembered model %s, if it still exists', async (saved, shown) => {
    userStorage.getItem.mockImplementation((async (k: string) =>
      k === 'preferences' ? JSON.stringify({ model: saved }) : null) as never);
    render(<ChatView variant="page" />);
    expect(await screen.findByRole('button', { name: `Model: ${shown}` })).toBeInTheDocument();
    userStorage.getItem.mockImplementation(async () => null);
  });

  it('keeps the chosen model when the list can’t be read', async () => {
    const saved = (id: string | null) =>
      userStorage.getItem.mockImplementation((async (k: string) =>
        k === 'preferences' && id ? JSON.stringify({ model: id }) : null) as never);
    saved('any/other');
    fetchModels.mockRejectedValue(new Error('502'));
    streamCompletion.mockResolvedValue({ content: 'Hi', reasoning: '', toolCalls: [], finishReason: 'stop' });
    const view = render(<ChatView variant="page" />);
    await waitFor(() => expect(fetchModels).toHaveBeenCalled());
    // The list works again by the time of the message, which gets the model's abilities.
    fetchModels.mockResolvedValue({
      models: [{ id: 'any/other', label: 'Any Other', contextLength: 1000000, vision: true }],
    });
    fireEvent.change(screen.getByTestId(testIds.chat.input), { target: { value: 'hello' } });
    fireEvent.click(screen.getByTestId(testIds.chat.send));
    await waitFor(() => expect(streamCompletion).toHaveBeenCalled());
    const sent = streamCompletion.mock.calls[0][0];
    expect(sent.model).toBe('any/other');
    expect(sent.tools.map((t: { function: { name: string } }) => t.function.name)).toContain('look_at_dashboard');
    view.unmount();
    saved(null);
  });

  describe('after the saved rules and choices could not be read', () => {
    /** Grafana's storage: a failed read looks like an empty one. */
    const storage = (data: Record<string, string>, failing = { reads: 2 }) => {
      userStorage.getItem.mockImplementation((async (k: string) =>
        failing.reads-- > 0 ? null : (data[k] ?? null)) as never);
      userStorage.setItem.mockImplementation((async (k: string, v: string) => {
        data[k] = v;
      }) as never);
      return data;
    };
    afterEach(() => {
      userStorage.getItem.mockImplementation(async () => null);
      userStorage.setItem.mockImplementation(async () => {});
    });
    const hook = async () => {
      const { result } = renderHook(() => useAssistant({ trackPage: false }));
      await waitFor(() => expect(result.current.ready).toBe(true));
      return result;
    };
    const rule = (id: string) => ({ id, text: `Rule ${id}`, enabled: true });

    it('keeps the saved rules when one is added', async () => {
      const data = storage({ rules: JSON.stringify([rule('1'), rule('2')]) });
      const result = await hook();
      expect(result.current.userRules).toEqual([]);
      await act(async () => {
        await result.current.saveUserRules([rule('new')]);
      });
      expect(JSON.parse(data.rules)).toEqual([rule('1'), rule('2'), rule('new')]);
      expect(result.current.userRules).toHaveLength(3);
      // Now they were seen, so they can be deleted.
      await act(async () => {
        await result.current.saveUserRules([rule('2')]);
      });
      expect(JSON.parse(data.rules)).toEqual([rule('2')]);
    });

    it('keeps the saved choices when another one is made', async () => {
      const data = storage({ preferences: JSON.stringify({ model: 'm2', contextSizes: { m2: 9000 } }) });
      const result = await hook();
      act(() => result.current.setEffort('high'));
      await waitFor(() =>
        expect(JSON.parse(data.preferences)).toEqual({ model: 'm2', effort: 'high', contextSizes: { m2: 9000 } })
      );
    });

    it('says so when Grafana did not save the rules', async () => {
      storage({ rules: '[]' });
      userStorage.setItem.mockImplementation(async () => {});
      const result = await hook();
      await expect(result.current.saveUserRules([rule('new')])).rejects.toThrow("didn't save");
    });
  });

  it('waits for the preferences before it sends a question by itself', async () => {
    const saved: Record<string, string> = {
      preferences: JSON.stringify({ model: 'm2', effort: 'high' }),
      rules: JSON.stringify([{ id: 'r', text: 'Answer in Hebrew', enabled: true }]),
    };
    userStorage.getItem.mockImplementation((async (k: string) => {
      await new Promise((r) => setTimeout(r, 100));
      return saved[k] ?? saved.rules;
    }) as never);
    streamCompletion.mockResolvedValue({ content: 'Hi', reasoning: '', toolCalls: [], finishReason: 'stop' });
    render(<ChatView variant="page" request={{ id: 1, prompt: 'Why?', autoSend: true } as never} />);
    await waitFor(() => expect(streamCompletion).toHaveBeenCalled());
    expect(streamCompletion.mock.calls[0][0]).toMatchObject({ model: 'm2' });
    expect(JSON.stringify(streamCompletion.mock.calls[0][0].messages)).toContain('Answer in Hebrew');
    userStorage.getItem.mockImplementation(async () => null);
  });

  it('answers with thinking, tools, the chosen model and usage', async () => {
    streamCompletion
      .mockImplementationOnce(async (_req, onUpdate) => {
        const turn = {
          content: '',
          reasoning: 'Check the DB.',
          toolCalls: [
            { id: 'c1', type: 'function', function: { name: 'query_sql', arguments: '{"query":"select 1"}' } },
          ],
        };
        onUpdate(turn);
        return turn;
      })
      .mockImplementationOnce(async (_req, onUpdate) => {
        const turn = {
          content: 'There are **10** sensors.',
          reasoning: '',
          toolCalls: [],
          usage: { promptTokens: 100, completionTokens: 20, cost: 0.0005 },
        };
        onUpdate(turn);
        return turn;
      });
    callTool.mockResolvedValue({ content: [{ type: 'text', text: '[{"count":10}]' }] });

    render(<ChatView variant="page" />);
    const input = await screen.findByTestId(testIds.chat.input);
    await waitFor(() => expect(input).not.toBeDisabled());
    fireEvent.change(input, { target: { value: 'How many sensors?' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(await screen.findByText('sensors.', { exact: false })).toBeInTheDocument();
    expect(screen.getByText('Ran SQL query')).toBeInTheDocument();
    expect(screen.getByText(/Thought/)).toBeInTheDocument();
    expect(screen.getByText(/Model One · 120 tokens · \$0\.0005/)).toBeInTheDocument();

    const req = streamCompletion.mock.calls[0][0];
    expect(req.model).toBe('m1');
    expect(req.effort).toBe('low');
    expect(req.messages[0].role).toBe('system');
    expect(req.messages[0].content).toContain("Always write in the language of the user's latest message");
    // Tools for data sources this Grafana doesn't have are left out.
    const toolNames = req.tools.map((t: { function: { name: string } }) => t.function.name);
    expect(toolNames).toContain('query_sql');
    expect(toolNames).not.toContain('query_prometheus');
    expect(toolNames).toContain('navigate_to');
  });

  it('opens with a request from openAssistant and sends it', async () => {
    streamCompletion.mockResolvedValue({ content: 'Done.', reasoning: '', toolCalls: [] });
    render(
      <ChatView variant="sidebar" request={{ requestId: 'x1', prompt: 'Summarize this dashboard', origin: 'test' }} />
    );
    expect(await screen.findByText('Done.')).toBeInTheDocument();
    expect(screen.getAllByText('Summarize this dashboard').length).toBeGreaterThan(0);
  });

  it('explains when the assistant is not configured', async () => {
    fetchConfig.mockResolvedValue({ ...config, configured: false });
    render(<ChatView variant="page" />);
    expect(await screen.findByText(/No model provider key is configured/)).toBeInTheDocument();
    expect(screen.getByTestId(testIds.chat.input)).toBeDisabled();
  });
});
