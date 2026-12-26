import {
  AgentDeps,
  ChatMessage,
  EMPTY_ANSWER,
  FailedError,
  MAX_TOOL_ROUNDS,
  STOPPED_NOTE,
  Step,
  StoppedError,
  closeAnswer,
  runAgent,
  truncate,
} from './agent';
import { AssistantTurn, applyChunk } from './stream';

const text = (content: string, reasoning = ''): AssistantTurn => ({ content, reasoning, toolCalls: [] });
const call = (id: string, name: string, args = '{}'): AssistantTurn => ({
  content: '',
  reasoning: '',
  toolCalls: [{ id, type: 'function', function: { name, arguments: args } }],
});

function deps(
  turns: AssistantTurn[],
  callTool: AgentDeps['callTool'] = async (name) => ({ text: `result of ${name}`, isError: false })
) {
  const seen: ChatMessage[][] = [];
  const d: AgentDeps = {
    complete: async (messages, onUpdate) => {
      seen.push(messages);
      const turn = turns.shift() ?? text('done');
      onUpdate(turn);
      return turn;
    },
    callTool,
  };
  return { d, seen };
}

const user: ChatMessage[] = [{ role: 'user', content: 'How many sensors?' }];

describe('runAgent', () => {
  it('runs tools and feeds the results back until the model answers', async () => {
    const callTool = jest.fn(async () => ({ text: '[{"count":10}]', isError: false }));
    const { d, seen } = deps(
      [call('c1', 'query_sql', '{"query":"select count(*) from sensors"}'), text('There are **10** sensors.')],
      callTool
    );
    let steps: Step[] = [];
    const { added } = await runAgent(user, d, (s) => (steps = s), new AbortController().signal);

    expect(callTool).toHaveBeenCalledWith(
      'query_sql',
      { query: 'select count(*) from sensors' },
      expect.any(AbortSignal)
    );
    expect(added).toEqual([
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'c1',
            type: 'function',
            function: { name: 'query_sql', arguments: '{"query":"select count(*) from sensors"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'c1', content: '[{"count":10}]' },
      { role: 'assistant', content: 'There are **10** sensors.' },
    ]);
    expect(seen[1]).toEqual([...user, added[0], added[1]]);
    expect(steps).toEqual([
      {
        kind: 'tool',
        id: 'c1',
        name: 'query_sql',
        args: '{"query":"select count(*) from sensors"}',
        status: 'done',
        result: '[{"count":10}]',
      },
      { kind: 'text', text: 'There are **10** sensors.' },
    ]);
  });

  it('reports tool errors to the model and keeps going', async () => {
    const callTool = jest
      .fn()
      .mockResolvedValueOnce({
        text: "You don't have the Grafana permissions this tool needs: datasources:create.",
        isError: true,
      })
      .mockRejectedValueOnce(new Error('network down'));
    const { d } = deps(
      [call('c1', 'create_datasource'), call('c2', 'list_datasources'), text('I could not do that.')],
      callTool
    );
    let steps: Step[] = [];
    const { added } = await runAgent(user, d, (s) => (steps = s), new AbortController().signal);

    expect(added[1]).toEqual({
      role: 'tool',
      tool_call_id: 'c1',
      content: "ERROR: You don't have the Grafana permissions this tool needs: datasources:create.",
    });
    expect(added[3]).toEqual({ role: 'tool', tool_call_id: 'c2', content: 'ERROR: Tool call failed: network down' });
    expect(steps.filter((s) => s.kind === 'tool').map((s) => (s as { status: string }).status)).toEqual([
      'error',
      'error',
    ]);
  });

  it('at the round limit, answers once more without tools and can be continued', async () => {
    const turns = [
      ...Array.from({ length: MAX_TOOL_ROUNDS }, (_, i) => call(`c${i}`, 'search_dashboards', `{"query":"q${i}"}`)),
      { ...call('late', 'search_dashboards'), content: 'Done: panels A and B. Left: panel C.' },
    ];
    const callTool = jest.fn(async () => ({ text: '[]', isError: false }));
    const opts: Array<{ noTools?: boolean } | undefined> = [];
    const d: AgentDeps = {
      complete: async (_messages, onUpdate, _signal, o) => {
        opts.push(o);
        const turn = turns.shift()!;
        onUpdate(turn);
        return turn;
      },
      callTool,
    };
    const result = await runAgent(user, d, () => {}, new AbortController().signal);

    expect(callTool).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS);
    expect(opts[opts.length - 1]).toEqual({ noTools: true });
    expect(result.limitReached).toBe(true);
    expect(result.added[result.added.length - 1]).toEqual({
      role: 'assistant',
      content: 'Done: panels A and B. Left: panel C.',
    });
    // Every tool call in the history has its result (valid for the next request).
    const callIds = result.added.flatMap((m) => (m.role === 'assistant' ? (m.tool_calls ?? []).map((c) => c.id) : []));
    const resultIds = result.added.flatMap((m) => (m.role === 'tool' ? [m.tool_call_id] : []));
    expect(resultIds).toEqual(callIds);
  });

  it('tells the model to stop repeating the same call', async () => {
    const same = () => call(`c${Math.random()}`, 'query_sql', '{"query":"select 1"}');
    const { d, seen } = deps([same(), same(), same(), text('ok')]);
    await runAgent(user, d, () => {}, new AbortController().signal);
    const toolResults = seen[3].filter((m) => m.role === 'tool').map((m) => m.content as string);
    expect(toolResults[1]).not.toContain("Don't repeat it");
    expect(toolResults[2]).toContain("Don't repeat it");
  });

  it('rethrows when stopped during a tool call', async () => {
    const controller = new AbortController();
    const { d } = deps([call('c1', 'query_sql')], async () => {
      controller.abort();
      throw new Error('aborted');
    });
    const stopped = await runAgent(user, d, () => {}, controller.signal).catch((e) => e);
    expect(stopped).toBeInstanceOf(StoppedError);
    // The call that didn't run gets a result, so the history stays valid.
    expect(stopped.added.map((m: ChatMessage) => m.role)).toEqual(['assistant', 'tool', 'assistant']);
    expect(stopped.added[1]).toMatchObject({ role: 'tool', tool_call_id: 'c1' });
    expect(stopped.added[2].content).toBe(STOPPED_NOTE);
  });

  it('shows thinking before the answer, sums usage and reports tool results', async () => {
    const afterTool = jest.fn();
    const turns: AssistantTurn[] = [
      {
        ...call('c1', 'search_dashboards'),
        reasoning: 'Look it up.',
        usage: { promptTokens: 10, completionTokens: 2, cost: 0.001 },
      },
      { ...text('Found it.', 'Summarize.'), usage: { promptTokens: 20, completionTokens: 3, cost: 0.002 } },
    ];
    const { d } = deps(turns);
    d.afterTool = afterTool;
    let t = 0;
    let steps: Step[] = [];
    const { usage } = await runAgent(
      user,
      d,
      (s) => (steps = s),
      new AbortController().signal,
      () => (t += 1000)
    );
    expect(steps.map((s) => s.kind)).toEqual(['thinking', 'tool', 'thinking', 'text']);
    expect(steps[0]).toMatchObject({ kind: 'thinking', text: 'Look it up.' });
    expect(usage.promptTokens).toBe(30);
    expect(usage.cost).toBeCloseTo(0.003);
    expect(afterTool).toHaveBeenCalledWith('search_dashboards', {
      text: 'result of search_dashboards',
      isError: false,
    });
  });

  it('sends a tool image to the model in this run only, and keeps a note in history', async () => {
    const seen: ChatMessage[][] = [];
    const turns: AssistantTurn[] = [call('s1', 'look_at_dashboard'), text('The pH panel shows No data.')];
    let i = 0;
    const d: AgentDeps = {
      complete: async (messages) => {
        seen.push(messages);
        return turns[i++];
      },
      callTool: async () => ({
        text: 'Screenshot of x. The image follows.',
        historyText: 'A screenshot was shown.',
        image: 'data:image/jpeg;base64,AAA',
        isError: false,
      }),
    };
    let steps: Step[] = [];
    const { added } = await runAgent(user, d, (st) => (steps = st), new AbortController().signal);
    const second = seen[1];
    expect(second[second.length - 2]).toEqual({
      role: 'tool',
      tool_call_id: 's1',
      content: 'Screenshot of x. The image follows.',
    });
    expect(second[second.length - 1]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Image from look_at_dashboard (call s1):' },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAA' } },
      ],
    });
    expect(added.some((m) => m.role === 'user')).toBe(false);
    expect(added[1]).toEqual({ role: 'tool', tool_call_id: 's1', content: 'A screenshot was shown.' });
    expect(steps.find((st) => st.kind === 'tool')).toMatchObject({ image: 'data:image/jpeg;base64,AAA' });
  });

  it('keeps the work done when the model fails later', async () => {
    const { d } = deps([call('c1', 'list_datasources')]);
    const complete = d.complete;
    let n = 0;
    d.complete = async (m, onUpdate, signal) => {
      if (++n === 2) {
        onUpdate(text('So far'));
        throw new Error('Overloaded');
      }
      return complete(m, onUpdate, signal);
    };
    const e = await runAgent(user, d, () => {}, new AbortController().signal).catch((x) => x);
    expect(e).toBeInstanceOf(FailedError);
    expect(e.message).toBe('Overloaded');
    expect(e.added.map((m: ChatMessage) => m.role)).toEqual(['assistant', 'tool', 'assistant']);
    expect(e.added[2].content).toMatch(/^So far\n\n\[This answer failed here/);
  });

  it('does not run a call whose arguments were cut off, and keeps the history valid', async () => {
    const callTool = jest.fn();
    const { d, seen } = deps([call('c1', 'create_dashboard', '{"title":"a'), text('sorry')], callTool);
    await runAgent(user, d, () => {}, new AbortController().signal);
    expect(callTool).not.toHaveBeenCalled();
    const [asked, result] = seen[1].slice(1) as [Extract<ChatMessage, { role: 'assistant' }>, ChatMessage];
    expect(asked.tool_calls![0].function.arguments).toBe('{}');
    expect(result.content).toMatch(/not complete JSON/);
  });

  it('reports an empty answer, and one cut off at the output limit', async () => {
    const signal = new AbortController().signal;
    await expect(runAgent(user, deps([text('')]).d, () => {}, signal)).rejects.toThrow(EMPTY_ANSWER);
    const cut = await runAgent(user, deps([{ ...text('half'), finishReason: 'length' }]).d, () => {}, signal);
    expect(cut.cutOff).toBe(true);
  });

  it('runs neighbouring read-only calls together and keeps the results in order', async () => {
    let running = 0;
    let most = 0;
    const { d, seen } = deps(
      [{ content: '', reasoning: '', toolCalls: ['a', 'b', 'c'].flatMap((id) => call(id, id).toolCalls) }, text('ok')],
      async (name) => {
        most = Math.max(most, ++running);
        await new Promise((r) => setTimeout(r, name === 'a' ? 20 : 1));
        running--;
        return { text: name, isError: false };
      }
    );
    d.canRunTogether = (name) => name !== 'c';
    await runAgent(user, d, () => {}, new AbortController().signal);
    expect(most).toBe(2);
    expect(seen[1].filter((m) => m.role === 'tool').map((m) => m.content)).toEqual(['a', 'b', 'c']);
  });

  it('runs nothing more once the user has stopped, and keeps what finished', async () => {
    const stop = new AbortController();
    const ran: string[] = [];
    const { d } = deps(
      [{ content: '', reasoning: '', toolCalls: ['one', 'two', 'three'].map((n) => call(n, n).toolCalls[0]) }],
      async (name) => {
        ran.push(name);
        stop.abort();
        return { text: `did ${name}`, isError: false };
      }
    );
    const e = await runAgent(user, { ...d, afterTool: () => ran.push('navigated') }, () => {}, stop.signal).catch(
      (x) => x
    );
    expect(ran).toEqual(['one']);
    expect(e).toBeInstanceOf(StoppedError);
    const results = e.added.filter((m: ChatMessage) => m.role === 'tool').map((m: ChatMessage) => m.content);
    expect(results).toEqual(['did one', expect.stringMatching(/^Not run/), expect.stringMatching(/^Not run/)]);
  });

  it('gives every tool call an id of its own', async () => {
    const { d } = deps([call('tool_0', 'a'), call('tool_0', 'b'), call('', 'c'), text('ok')]);
    const { added } = await runAgent(user, d, () => {}, new AbortController().signal);
    const ids = added.flatMap((m) => (m.role === 'assistant' ? (m.tool_calls ?? []).map((c) => c.id) : []));
    expect(new Set(ids).size).toBe(3);
    expect(ids).not.toContain('');
    expect(added.flatMap((m) => (m.role === 'tool' ? [m.tool_call_id] : []))).toEqual(ids);
  });

  it('closes a call left open although an earlier one had the same id', () => {
    const c = call('tool_0', 'a').toolCalls;
    const added: ChatMessage[] = [
      { role: 'assistant', content: '', tool_calls: c },
      { role: 'tool', tool_call_id: 'tool_0', content: 'x' },
      { role: 'assistant', content: '', tool_calls: c },
    ];
    expect(closeAnswer(added, '', 'note', 'not run').map((m) => m.role)).toEqual([
      'assistant',
      'tool',
      'assistant',
      'tool',
      'assistant',
    ]);
  });

  it('gives reasoning_content back to servers that send it, and only to them', async () => {
    const think = applyChunk(call('c1', 'a'), { choices: [{ delta: { reasoning_content: 'Hmm' } }] });
    const { d, seen } = deps([think, text('ok')]);
    await runAgent(user, d, () => {}, new AbortController().signal);
    expect(seen[1][1]).toMatchObject({ role: 'assistant', reasoning_content: 'Hmm' });
    const other = deps([applyChunk(call('c1', 'a'), { choices: [{ delta: { reasoning: 'Hmm' } }] }), text('ok')]);
    await runAgent(user, other.d, () => {}, new AbortController().signal);
    expect(other.seen[1][1]).not.toHaveProperty('reasoning_content');
  });

  it('gives such servers the field on messages that have no reasoning too', async () => {
    const history: ChatMessage[] = [
      ...user,
      { role: 'assistant', content: 'Hi', reasoning_content: 'Greet' },
      { role: 'user', content: 'Again' },
      { role: 'assistant', content: '[This answer failed here: timeout]' },
      { role: 'user', content: 'And now?' },
    ];
    const { d, seen } = deps([text('ok')]);
    await runAgent(history, d, () => {}, new AbortController().signal);
    expect(seen[0].map((m) => (m.role === 'assistant' ? m.reasoning_content : '-'))).toEqual([
      '-',
      'Greet',
      '-',
      '',
      '-',
    ]);
    expect(history[3]).not.toHaveProperty('reasoning_content');
  });

  it('truncates large tool results', () => {
    expect(truncate('abcdef', 3)).toBe('abc\n…[truncated 3 characters]');
    expect(truncate('abc', 3)).toBe('abc');
  });
});
