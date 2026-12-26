import { streamCompletion } from '../assistant/backendClient';
import { createInlineAssistant, registerInlineAssistant } from './inline';

jest.mock('../assistant/backendClient', () => ({
  streamCompletion: jest.fn(
    async (req: { tools?: unknown[]; messages: Array<{ role: string }> }, onUpdate: (t: unknown) => void) => {
      const hasToolResult = req.messages.some((m) => m.role === 'tool');
      if (req.tools?.length && !hasToolResult) {
        const turn = {
          content: '',
          reasoning: '',
          toolCalls: [{ id: 't1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }],
        };
        onUpdate(turn);
        return turn;
      }
      for (const content of ['Hel', 'Hello']) {
        onUpdate({ content, reasoning: '', toolCalls: [] });
      }
      return { content: 'Hello', reasoning: '', toolCalls: [] };
    }
  ),
}));

describe('inline assistant', () => {
  it('registers the globals the SDK looks up', async () => {
    registerInlineAssistant();
    const w = window as unknown as Record<string, unknown>;
    expect(typeof w.__grafanaAssistantInlineFactory__).toBe('function');
    expect(typeof w.__grafanaAssistantInlineInitializer__).toBe('function');
    const assistant = await (w.__grafanaAssistantInlineFactory__ as (o: string) => Promise<unknown>)('test');
    // The SDK calls all three; a missing one crashes the component that uses it.
    for (const method of ['sendPrompt', 'cancel', 'dispose']) {
      expect(assistant).toHaveProperty(method, expect.any(Function));
    }
  });

  it('streams deltas and completes', async () => {
    const deltas: string[] = [];
    const onComplete = jest.fn();
    await createInlineAssistant('test').sendPrompt({ prompt: 'Say hello', onDelta: (d) => deltas.push(d), onComplete });
    expect(deltas.join('')).toBe('Hello');
    expect(onComplete).toHaveBeenCalledWith('Hello');
  });

  it('can be disposed of, also while it is answering', async () => {
    const assistant = createInlineAssistant('test');
    assistant.dispose();
    const onError = jest.fn();
    jest.mocked(streamCompletion).mockImplementationOnce(async (_req, _onUpdate, signal) => {
      assistant.dispose();
      throw new DOMException(String(signal.aborted), 'AbortError');
    });
    await assistant.sendPrompt({ prompt: 'x', onError });
    expect(onError).not.toHaveBeenCalled();
  });

  it('follows the settings of the caller', async () => {
    jest.mocked(streamCompletion).mockClear();
    const tool = { name: 'lookup', description: 'Look up', inputSchema: {}, invoke: async () => 'found' };
    const config = { maxSteps: 2, reasoningLevel: 'max' as const, maxTokens: 50 };
    await createInlineAssistant('test', config).sendPrompt({ prompt: 'x', tools: [tool] });
    const requests = jest.mocked(streamCompletion).mock.calls.map(([req]) => req);
    expect(requests).toMatchObject([{ effort: 'high', maxTokens: 50 }, { effort: 'high' }]);
    expect(requests.map((q) => Boolean(q.tools))).toEqual([true, false]);
  });

  it('runs tools passed by the caller', async () => {
    const invoke = jest.fn(async () => 'found');
    const onComplete = jest.fn();
    await createInlineAssistant('test').sendPrompt({
      prompt: 'Look up x',
      tools: [{ name: 'lookup', description: 'Look up', inputSchema: { type: 'object' }, invoke }],
      onComplete,
    });
    expect(invoke).toHaveBeenCalledWith({ q: 'x' }, expect.anything());
    expect(onComplete).toHaveBeenCalledWith('Hello');
  });
});
