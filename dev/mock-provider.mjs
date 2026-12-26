// A scripted OpenAI-compatible provider: streams reasoning, text and tool
// calls without a real model or key, so the UI can be tried and tested offline.
//   node dev/mock-provider.mjs [host] [port]        (default 127.0.0.1 8099)
// Set the plugin's provider URL to http://<host>:<port>/v1 and any API key.
// What the last user message contains picks the scenario; see SCENARIOS.
import http from 'node:http';

const host = process.argv[2] ?? '127.0.0.1';
const port = Number(process.argv[3] ?? 8099);
const DELAY = Number(process.env.MOCK_DELAY_MS ?? 25);

const PROM = process.env.MOCK_PROM_UID ?? 'prom';
const say = (text, reasoning) => ({ text, reasoning });
const call = (name, args, text, reasoning) => ({ calls: [[name, args]], text, reasoning });

const TABLE = `Prometheus is using about **62 MB** of memory, and it has been steady.

| Time | Memory | Change |
| --- | ---: | ---: |
| 15 min ago | 58.1 MB | |
| 10 min ago | 60.4 MB | +2.3 MB |
| Now | 62.0 MB | +1.6 MB |

The query I used:

\`\`\`promql
process_resident_memory_bytes{job="prometheus"}
\`\`\`

- Growth of about 4 MB in 15 minutes is **normal** after a restart
- There is no sign of a leak, but check again in an hour

See the [Grafana Health](/d/grafana-health) dashboard for the full picture.`;

// Each scenario is a list of turns; a turn is picked by the number of
// assistant messages since the last user message.
const SCENARIOS = [
  [/chart|plot|graph/i, [
    call('show_chart', { title: 'Prometheus memory', datasourceUid: PROM, queries: [{ expr: 'process_resident_memory_bytes' , legendFormat: '{{job}}' }], from: 'now-30m', unit: 'bytes' }, undefined, 'A chart shows the trend best.'),
    say('Memory rises after a start and then **levels off**. Grafana uses several times more than Prometheus.'),
  ]],
  [/memory/i, [
    call('query_prometheus', { datasourceUid: PROM, expr: 'process_resident_memory_bytes{job="prometheus"}', queryType: 'range', startTime: 'now-15m', endTime: 'now', stepSeconds: 60 }, 'Let me check the memory metric.', 'The user wants memory use over the last 15 minutes. I will run a range query on process_resident_memory_bytes.'),
    say(TABLE, 'The value rose slightly. I will summarize it in a table.'),
  ]],
  [/data ?sources/i, [
    call('list_datasources', {}),
    say('You have two data sources:\n\n1. **Prometheus**: metrics from this server\n2. **TestData**: generated sample data'),
  ]],
  [/dashboard/i, [
    { calls: [['search_dashboards', { query: 'health' }], ['get_dashboard_summary', { uid: 'grafana-health' }]], reasoning: 'I should look at the dashboard first.' },
    say('**Grafana Health** has four panels:\n\n- **HTTP requests/s** by handler\n- **Goroutines**, currently red because the threshold is very low\n- **Memory (RSS)**\n- **Random walk**, which is sample data\n\nThe red goroutine count looks alarming, but it is a threshold problem, not a fault.'),
  ]],
  [/long/i, [say(Array.from({ length: 40 }, (_, i) => `## Section ${i + 1}\n\nThis paragraph is here to make the answer long, so scrolling, stopping and layout can be checked while it streams.`).join('\n\n'))]],
  [/slow/i, [{ text: 'word '.repeat(600), delay: 100 }]],
  [/tool ?error/i, [call('query_prometheus', { datasourceUid: 'missing', expr: 'up', queryType: 'instant', endTime: 'now' }), say('That data source does not exist, so the query failed.')]],
  [/loop/i, Array.from({ length: 60 }, (_, i) => call('list_datasources', { offset: i }))],
  [/midstream/i, [{ text: 'This answer breaks off here', error: 'Upstream model overloaded' }]],
  [/cut ?off/i, [{ text: 'This answer reaches the output limit and stops in the middle of a', finish: 'length' }]],
  [/empty/i, [say('')]],
  [/many steps/i, [
    { calls: [['search_dashboards', { query: 'a' }], ['list_datasources', {}], ['search_folders', { query: 'ops' }]], reasoning: 'Start broad.' },
    { calls: [['query_prometheus', { datasourceUid: PROM, expr: 'up', queryType: 'instant', endTime: 'now' }], ['query_prometheus', { datasourceUid: 'missing', expr: 'up', queryType: 'instant', endTime: 'now' }]] },
    say('Everything is up.'),
  ]],
  [/hebrew|עברית/i, [say('הזיכרון **יציב** ועומד על `62 MB`.\n\n- אין סימן לדליפה\n- כדאי לבדוק שוב בעוד שעה')]],
];
const HTTP_ERRORS = { 'error 401': 401, 'error 402': 402, 'error 429': 429, 'error 500': 500 };

const textOf = (c) => (typeof c === 'string' ? c : (c ?? []).map((p) => p.text ?? '').join(' '));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

http.createServer(async (req, res) => {
  if (req.method === 'GET') {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [
      { id: 'mock/fast', name: 'Mock Fast', context_length: 128000, supported_parameters: ['tools', 'reasoning'], architecture: { input_modalities: ['text', 'image'] } },
      { id: 'mock/small', name: 'Mock Small', context_length: 32000, supported_parameters: ['tools'], architecture: { input_modalities: ['text'] } },
      { id: 'mock/large', name: 'Mock Large', context_length: 1000000, supported_parameters: ['tools', 'reasoning'], architecture: { input_modalities: ['text', 'image'] }, pricing: { prompt: '0.000003', completion: '0.000015' } },
      { id: 'mock/free', name: 'Mock Free', context_length: 64000, supported_parameters: ['tools'], pricing: { prompt: '0', completion: '0' } },
      { id: 'mock/no-tools', name: 'Mock Without Tools', supported_parameters: ['temperature'] },
      ...Array.from({ length: 120 }, (_, i) => ({ id: `vendor/model-${i}`, name: `Vendor Model ${i}`, context_length: 32000, supported_parameters: ['tools'], pricing: { prompt: '0.0000002', completion: '0.0000008' } })),
    ] }));
    return;
  }
  let raw = '';
  for await (const c of req) { raw += c; }
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    res.statusCode = 400;
    res.end('{"error":{"message":"invalid JSON"}}');
    return;
  }
  const messages = body.messages ?? [];
  const last = messages.map((m) => m.role).lastIndexOf('user');
  const prompt = textOf(messages[last]?.content).split('\n\n[Context]\n')[0];
  const round = messages.slice(last + 1).filter((m) => m.role === 'assistant').length;
  for (const [k, status] of Object.entries(HTTP_ERRORS)) {
    if (prompt.includes(k)) {
      res.statusCode = status;
      res.end(JSON.stringify({ error: { message: `Mock ${status}`, code: status } }));
      return;
    }
  }
  const turns = SCENARIOS.find(([re]) => re.test(prompt))?.[1] ?? [say(`You said: “${prompt.slice(0, 200)}”`)];
  const turn = turns[Math.min(round, turns.length - 1)];
  if (!body.stream) {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: turn.text ?? '' }, finish_reason: 'stop' }] }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  let open = true;
  res.on('close', () => (open = false));
  const send = (o) => open && res.write(`data: ${JSON.stringify(o)}\n\n`);
  const delta = (d, finish_reason = null) => send({ choices: [{ index: 0, delta: d, finish_reason }] });
  const stream = async (key, text) => {
    for (const w of text?.match(/\S+\s*|\s+/g) ?? []) {
      if (!open) { return; }
      delta({ [key]: w });
      await sleep(turn.delay ?? DELAY);
    }
  };
  if (body.reasoning?.effort !== 'none') { await stream('reasoning', turn.reasoning); }
  await stream('content', turn.text);
  for (const [i, [name, args]] of (turn.calls ?? []).entries()) {
    const a = JSON.stringify(args);
    delta({ tool_calls: [{ index: i, id: `call_${round}_${i}`, type: 'function', function: { name, arguments: '' } }] });
    delta({ tool_calls: [{ index: i, function: { arguments: a.slice(0, 5) } }] });
    delta({ tool_calls: [{ index: i, function: { arguments: a.slice(5) } }] });
  }
  if (turn.error) { send({ error: { message: turn.error, code: 502 } }); }
  delta({}, turn.finish ?? (turn.calls ? 'tool_calls' : 'stop'));
  send({ choices: [], usage: { prompt_tokens: Math.round(raw.length / 4), completion_tokens: Math.round((turn.text ?? '').length / 4), cost: 0.00042 } });
  if (open) { res.write('data: [DONE]\n\n'); res.end(); }
}).listen(port, host, () => console.log(`Mock provider on http://${host}:${port}/v1`));
