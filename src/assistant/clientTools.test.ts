import { locationService } from '@grafana/runtime';
import {
  alertDraftUrl,
  applyPatch,
  buildClientTools,
  changedIntegrations,
  dashboardToOpen,
  durationMs,
  exploreUrl,
  hasOwnContent,
  mergeIntegrations,
  neutralThresholds,
  normalizeRuleQueries,
  provisionedRefusal,
  onDashboardPath,
  silenceChanges,
  durationText,
  panelReport,
  splitSecrets,
  holds,
  navigate,
  ruleFormChanges,
  safeGrafanaPath,
} from './clientTools';
import { classicToV2 } from './dashboardJson';

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
});

// A router that moves to the pushed path (tools wait until the page changed).
const router = { path: '/d/abc', stuck: false, redirect: '' };
jest.mock('@grafana/runtime', () => ({
  config: { namespace: 'org-7', bootData: { user: { orgId: 7 } } },
  locationService: {
    push: jest.fn((p: string) => {
      router.path = router.stuck ? router.path : router.redirect || p.split('?')[0];
    }),
    getLocation: () => ({ pathname: router.path, search: '?x=1' }),
  },
  getAppEvents: () => ({ publish: jest.fn() }),
}));

const names = (tools: ReturnType<typeof buildClientTools>) => tools.map((t) => t.definition.function.name);
const signal = new AbortController().signal;

describe('client tools', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Object.assign(router, { path: '/d/abc', stuck: false, redirect: '' });
  });

  it('only navigates to in-app paths', async () => {
    expect(safeGrafanaPath('/d/abc')).toBe('/d/abc');
    expect(safeGrafanaPath('https://evil.example')).toBeNull();
    expect(safeGrafanaPath('//evil.example')).toBeNull();
    const nav = buildClientTools({}).find((t) => t.definition.function.name === 'navigate_to')!;
    expect((await nav.run({ path: 'https://evil.example' }, signal)).isError).toBe(true);
    expect((await nav.run({ path: '/explore' }, signal)).isError).toBe(false);
    expect(locationService.push).toHaveBeenCalledWith('/explore');
  });

  it('opens a dashboard that update_dashboard created, unless it is already open', () => {
    expect(dashboardToOpen('update_dashboard', '{"uid":"new1","url":"/d/new1/kit4"}', '/d/abc')).toBe('/d/new1/kit4');
    expect(dashboardToOpen('update_dashboard', '{"uid":"abc"}', '/d/abc/x')).toBeNull();
    expect(dashboardToOpen('update_dashboard', 'saved: "uid": "z9"', '/')).toBe('/d/z9');
    expect(dashboardToOpen('update_dashboard', '{"uid":"node"}', '/d/node-exporter/x')).toBe('/d/node');
    expect(dashboardToOpen('search_dashboards', '{"uid":"x"}', '/')).toBeNull();
  });

  it('edits the open dashboard with edit_dashboard (JSON Patch), unsaved, and reads it with get_current', async () => {
    const openSpec = classicToV2({
      title: 'Kit4',
      time: { from: 'now-7d', to: 'now' },
      panels: [
        {
          id: 4,
          type: 'stat',
          title: 'pH',
          gridPos: { x: 0, y: 0, w: 6, h: 4 },
          fieldConfig: { defaults: { unit: 'none' }, overrides: [] },
        },
      ],
    }).spec;
    const api = {
      getAvailableCommands: () => ['RENDER_PLAN', 'ADD_PANEL', 'GET_SPEC', 'APPLY_SPEC'],
      getPayloadSchema: () => null,
      execute: jest.fn(async (m: { type: string }) =>
        m.type === 'GET_SPEC' ? { success: true, data: { spec: openSpec } } : { success: true }
      ),
    };
    const tools = buildClientTools({ mutationApi: api });
    expect(names(tools)).toEqual(
      expect.arrayContaining(['get_current', 'open_dashboard', 'create_dashboard', 'edit_dashboard'])
    );
    expect(names(tools)).not.toContain('dashboard_execute');
    expect(names(tools)).not.toContain('dashboard_commands');

    const read = tools.find((t) => t.definition.function.name === 'get_current')!;
    const current = JSON.parse((await read.run({}, signal)).text);
    expect(current).toMatchObject({ kind: 'dashboard', uid: 'abc' });
    expect(current.dashboard.panels[0]).toMatchObject({ id: 4, title: 'pH' });

    const apply = tools.find((t) => t.definition.function.name === 'edit_dashboard')!;
    const result = await apply.run(
      { operations: [{ op: 'replace', path: '/panels/id=4/fieldConfig/defaults/unit', value: 'percent' }] },
      signal
    );
    expect(result.isError).toBe(false);
    const applied = api.execute.mock.calls
      .map((c) => c[0] as { type: string; payload: { spec: Record<string, any> } })
      .find((m) => m.type === 'APPLY_SPEC')!;
    expect(applied.payload.spec.elements['panel-4'].spec.vizConfig.spec.fieldConfig.defaults.unit).toBe('percent');
    expect(applied.payload.spec.title).toBe('Kit4');
    expect(locationService.push).not.toHaveBeenCalledWith('/dashboard/new');
    expect(
      (await apply.run({ operations: [{ op: 'replace', path: '/panels/id=99/title', value: 'x' }] }, signal)).isError
    ).toBe(true);
  });

  it('applies JSON Patch with id selectors', () => {
    const doc = {
      panels: [
        { id: 1, title: 'a' },
        { id: 2, title: 'b' },
      ],
    };
    expect(applyPatch(doc, [{ op: 'replace', path: '/panels/id=2/title', value: 'B' }]).panels[1].title).toBe('B');
    expect(applyPatch(doc, [{ op: 'add', path: '/panels/-', value: { id: 3 } }]).panels).toHaveLength(3);
    expect(applyPatch(doc, [{ op: 'remove', path: '/panels/id=1' }]).panels.map((p: { id: number }) => p.id)).toEqual([
      2,
    ]);
    expect(doc.panels).toHaveLength(2);
  });

  it('calls functions other plugins expose', async () => {
    const fn = jest.fn(async (a: unknown) => ({ got: a }));
    const tool = buildClientTools({ functions: [{ namespace: 'slo', functions: { list: fn } }] }).find(
      (t) => t.definition.function.name === 'call_plugin_function'
    )!;
    expect(tool.definition.function.description).toContain('slo.list');
    expect((await tool.run({ namespace: 'slo', function: 'list', args: [1] }, signal)).text).toContain('"got": 1');
    expect((await tool.run({ namespace: 'slo', function: 'nope' }, signal)).isError).toBe(true);
  });

  it('saves previews to user storage and opens the core preview route', async () => {
    const storage = { setItem: jest.fn(async () => {}) };
    const preview = buildClientTools({ userStorage: storage }).find(
      (t) => t.definition.function.name === 'preview_dashboard'
    )!;
    await preview.run({ dashboard: { title: 'Draft' } }, signal);
    const [key, value] = (storage.setItem as jest.Mock).mock.calls[0];
    expect(JSON.parse(value)).toEqual({ title: 'Draft' });
    expect(locationService.push).toHaveBeenCalledWith(`/dashboard/assistant-preview/${encodeURIComponent(btoa(key))}`);
  });

  it('offers look_at_dashboard only with a capture function, and returns the image', async () => {
    expect(names(buildClientTools({}))).not.toContain('look_at_dashboard');
    const capture = jest.fn(async () => ({
      dataUrl: 'data:image/jpeg;base64,AAA',
      width: 800,
      height: 400,
      description: 'panel "pH"',
      scale: 1,
    }));
    const tool = buildClientTools({ capture }).find((t) => t.definition.function.name === 'look_at_dashboard')!;
    const result = await tool.run({ panel: 'pH' }, signal);
    expect(capture).toHaveBeenCalledWith({ panel: 'pH', part: undefined }, signal);
    expect(result).toMatchObject({ isError: false, image: 'data:image/jpeg;base64,AAA' });
    expect(result.text).toContain('panel "pH"');
    capture.mockRejectedValueOnce(new Error('No panel matches "x"'));
    expect(await tool.run({ panel: 'x' }, signal)).toMatchObject({ isError: true });
  });

  it('lists the live commands (without planning ones), refuses plan previews, and waits for new dashboards', async () => {
    let mounted = false;
    let live: unknown = { elements: {} };
    const api = {
      getAvailableCommands: () =>
        mounted ? ['RENDER_PLAN', 'ADD_PANEL', 'UPDATE_DASHBOARD_SETTINGS'] : ['RENDER_PLAN'],
      getPayloadSchema: () => null,
      execute: jest.fn(async (m: { type: string; payload?: any }) => {
        live = m.type === 'APPLY_SPEC' ? m.payload.spec : live;
        return m.type === 'GET_SPEC' ? { success: true, data: { spec: live } } : { success: true };
      }),
    };
    const tools = buildClientTools({ mutationApi: api });
    const read = tools.find((t) => t.definition.function.name === 'get_current')!;
    expect(JSON.parse((await read.run({}, signal)).text).kind).toBe('page');

    const apply = tools.find((t) => t.definition.function.name === 'create_dashboard')!;
    setTimeout(() => (mounted = true), 50);
    api.getAvailableCommands = () =>
      mounted ? ['RENDER_PLAN', 'ADD_PANEL', 'APPLY_SPEC', 'GET_SPEC'] : ['RENDER_PLAN'];
    const result = await apply.run(
      {
        dashboard: {
          title: 'Kit4',
          time: { from: 'now-7d', to: 'now' },
          panels: [
            {
              id: 1,
              type: 'timeseries',
              title: 'pH',
              gridPos: { x: 0, y: 0, w: 12, h: 8 },
              datasource: { uid: 'pg' },
              targets: [{ refId: 'A', rawSql: 'select 1' }],
            },
          ],
        },
      },
      signal
    );
    expect(locationService.push).toHaveBeenCalledWith('/dashboard/new');
    expect(result.isError).toBe(false);
    expect(result.text).toContain('Applied "Kit4" (a new dashboard, 1 panels, time now-7d to now)');
    const applied = (api.execute as jest.Mock).mock.calls.find((c) => c[0].type === 'APPLY_SPEC')[0].payload.spec;
    expect(applied.elements['panel-1'].spec.data.spec.queries[0].spec.query).toMatchObject({
      datasource: { name: 'pg' },
      spec: { rawSql: 'select 1' },
    });
    expect(applied.layout.spec.items[0].spec).toMatchObject({ x: 0, y: 0, width: 12, height: 8 });
  });

  it('maps alert rule changes to form values, merging labels and annotations', () => {
    const current = {
      labels: [
        { key: 'team', value: 'platform' },
        { key: 'old', value: 'x' },
      ],
      annotations: [{ key: 'summary', value: 's' }],
    };
    const changes = ruleFormChanges(
      {
        title: 'pH low',
        pending_period: '10m',
        labels: { severity: 'warning', old: null },
        annotations: { description: 'd' },
        contact_point: 'Telegram',
      },
      current
    );
    expect(changes).toMatchObject({
      name: 'pH low',
      evaluateFor: '10m',
      labels: [
        { key: 'team', value: 'platform' },
        { key: 'severity', value: 'warning' },
      ],
      annotations: [
        { key: 'summary', value: 's' },
        { key: 'description', value: 'd' },
      ],
      manualRouting: true,
    });
    expect(Object.keys(ruleFormChanges({ uid: 'x' }))).toEqual([]);
    const url = decodeURIComponent(
      alertDraftUrl({ title: 'n', data: [{ refId: 'A' }], condition: 'A', labels: { a: '1' } })
    );
    expect(url).toContain('"name":"n"');
    expect(url).toContain('"labels":[{"key":"a","value":"1"}]');
  });

  it('parses silence durations', () => {
    expect(durationMs('2h')).toBe(7200000);
    expect(durationMs('1h30m')).toBe(5400000);
    expect(durationMs('1d')).toBe(86400000);
    expect(durationMs('soon')).toBeUndefined();
    expect(durationMs('30min')).toBe(1800000);
    expect(durationMs('2 hours')).toBe(7200000);
    expect(durationMs('1 hour and 30 minutes')).toBe(5400000);
    expect(durationMs('2h soon')).toBeUndefined();
    expect(durationMs('1M')).toBeUndefined();
    expect(durationText(5400000)).toBe('1h30m');
  });

  it('merges contact point integrations and builds silence and Explore values', () => {
    const items = [{ type: 'webhook', settings: { url: 'u' }, secureSettings: {}, disableResolveMessage: false }];
    expect(mergeIntegrations(items, [{ index: 0, disable_resolve_message: true }])[0]).toMatchObject({
      type: 'webhook',
      settings: { url: 'u' },
      disableResolveMessage: true,
    });
    expect(mergeIntegrations(items, [{ type: 'email', settings: { addresses: 'a@b.c' } }])).toHaveLength(2);
    expect(mergeIntegrations(items, [{ index: 0, remove: true }])).toEqual([]);
    expect(items[0].disableResolveMessage).toBe(false);

    const sil = silenceChanges({ matchers: [{ name: 'alertname', value: 'x' }], comment: 'c', duration: '2h' });
    expect(sil.matchers).toEqual([{ name: 'alertname', value: 'x', operator: '=' }]);
    expect(new Date(sil.endsAt).getTime() - new Date(sil.startsAt).getTime()).toBe(7200000);

    const url = decodeURIComponent(
      exploreUrl(
        { datasource_uid: 'pg', queries: [{ rawSql: 'select 1' }], from: 'now-24h' },
        () => 'grafana-postgresql-datasource'
      )
    );
    expect(url).toContain(
      '"queries":[{"refId":"A","datasource":{"uid":"pg","type":"grafana-postgresql-datasource"},"rawSql":"select 1"}]'
    );
    expect(url).toContain('"range":{"from":"now-24h","to":"now"}');
    expect(url).toMatch(/&orgId=7$/);
  });

  it('gives new stat and gauge panels a neutral threshold, keeping set ones and existing panels', () => {
    const dash: any = {
      panels: [
        { id: 1, type: 'stat' },
        { id: 2, type: 'gauge', fieldConfig: { defaults: { thresholds: { steps: [{ color: 'red', value: null }] } } } },
        { id: 3, type: 'timeseries' },
        { id: 4, type: 'row', panels: [{ id: 5, type: 'bargauge' }] },
        { id: 6, type: 'stat' },
      ],
    };
    neutralThresholds(dash, new Set([6]));
    const neutral = { mode: 'absolute', steps: [{ color: 'green', value: null }] };
    expect(dash.panels[0].fieldConfig.defaults.thresholds).toEqual(neutral);
    expect(dash.panels[1].fieldConfig.defaults.thresholds.steps[0].color).toBe('red');
    expect(dash.panels[2].fieldConfig).toBeUndefined();
    expect(dash.panels[3].panels[0].fieldConfig.defaults.thresholds).toEqual(neutral);
    expect(dash.panels[4].fieldConfig).toBeUndefined();
  });

  it('completes alert rule queries so the Grafana form accepts them', () => {
    const q = normalizeRuleQueries([
      { refId: 'A', datasourceUid: 'prom', relativeTimeRange: { from: 600 }, model: { expr: 'up' } },
      { refId: 'B', model: { type: 'reduce', expression: 'A' } },
      { datasourceUid: 'prom', relativeTimeRange: { from: '1h', to: '0' }, model: {} },
      { refId: 'D', datasourceUid: 'prom', model: { expr: 'up' } },
    ]);
    expect(q[0].relativeTimeRange).toEqual({ from: 600, to: 0 });
    expect(q[0].model.refId).toBe('A');
    expect(q[1].datasourceUid).toBe('__expr__');
    expect(q[1].relativeTimeRange).toBeUndefined();
    expect(q[2].refId).toBe('C');
    expect(q[2].relativeTimeRange).toEqual({ from: 3600, to: 0 });
    expect(q[3].relativeTimeRange).toEqual({ from: 600, to: 0 });
  });
});

describe('provisionedRefusal', () => {
  it('lets things made in the UI be edited', () => {
    expect(provisionedRefusal('Alert rule "A"', undefined, 'x')).toBeUndefined();
    expect(provisionedRefusal('Alert rule "A"', '', 'x')).toBeUndefined();
    expect(provisionedRefusal('Alert rule "A"', 'none', 'x')).toBeUndefined();
  });

  it('refuses provisioned things, naming the source and the alternative', () => {
    const api = provisionedRefusal('Alert rule "A"', 'api', 'Duplicate makes a copy.');
    expect(api).toContain('Alert rule "A" is provisioned (by the provisioning API');
    expect(api).toContain('Duplicate makes a copy.');
    expect(provisionedRefusal('Contact point "B"', 'file', 'x')).toContain('by a provisioning file');
  });
});

describe('load_skill', () => {
  const skills = [
    {
      id: 'plugin:qa:weather',
      localId: 'weather',
      title: 'Weather report',
      description: 'd',
      content: 'Call it with "TLV".',
    },
  ];
  const load = () => buildClientTools({ skills }).find((t) => t.definition.function.name === 'load_skill')!;

  it('is offered only when plugins provide skills', () => {
    expect(buildClientTools({}).some((t) => t.definition.function.name === 'load_skill')).toBe(false);
  });

  it('returns the instructions by id or local id', async () => {
    const signal = new AbortController().signal;
    expect((await load().run({ id: 'plugin:qa:weather' }, signal)).text).toContain('Call it with "TLV".');
    expect((await load().run({ id: 'weather' }, signal)).isError).toBe(false);
    expect((await load().run({ id: 'nope' }, signal)).isError).toBe(true);
  });
});

describe('onDashboardPath', () => {
  it('is true only on a dashboard page', () => {
    for (const [path, open] of [
      ['/', false],
      ['/alerting/list', false],
      ['/d/abc/my-dash', true],
      ['/dashboard/new', true],
    ] as const) {
      locationService.push(path);
      expect(onDashboardPath()).toBe(open);
    }
    locationService.push('/d/abc/x');
    expect(onDashboardPath('abc')).toBe(true);
    expect(onDashboardPath('other')).toBe(false);
    // Another dashboard whose uid only starts the same.
    locationService.push('/d/node-exporter/x');
    expect(onDashboardPath('node')).toBe(false);
    locationService.push('/d/a%20b');
    expect(onDashboardPath('a b')).toBe(true);
  });
});

describe('JSON Patch', () => {
  const doc = { title: 't', panels: [{ id: 4, targets: [{ refId: 'A' }] }] };
  const add = (path: string, value: unknown = 1) => applyPatch<any>(doc, [{ op: 'add', path, value }]);

  it('creates a missing list when something is appended to it', () => {
    expect(add('/templating/list/-').templating).toEqual({ list: [1] });
    expect(add('/panels/id=4/transformations/-').panels[0].transformations).toEqual([1]);
    expect(add('/time/from', 'now-1h').time).toEqual({ from: 'now-1h' });
  });

  it('selects items by name and refId too', () => {
    expect(add('/panels/id=4/targets/refId=A/hide', true).panels[0].targets[0].hide).toBe(true);
    expect(() => add('/templating/list/name=x/label')).toThrow('needs a list');
  });

  it('refuses paths that lead nowhere instead of ignoring them', () => {
    for (const path of ['/panels/7/title', '/panels/5', '/panels/title', '/title/x', 'panels', '/options/-1/-/x']) {
      expect(() => add(path)).toThrow();
    }
    expect(() => applyPatch(doc, [{ op: 'remove', path: '/panels/1' }])).toThrow('There is no item 1');
    expect(() => applyPatch(doc, [{ op: 'remove', path: '/refresh' }])).toThrow('Path not found');
    expect(() => applyPatch(doc, [{ op: 'replace', path: '/title' }])).toThrow('"value" is missing');
  });

  it('never reaches the prototype', () => {
    expect(() => add('/__proto__/zz')).toThrow('Invalid path');
    expect(() => add('/constructor/prototype/zz')).toThrow('Invalid path');
    expect(({} as Record<string, unknown>).zz).toBeUndefined();
  });
});

describe('navigation', () => {
  beforeEach(() => Object.assign(router, { path: '/d/abc', stuck: false, redirect: '' }));

  it('says whether the page really changed', async () => {
    expect(await navigate('/alerting/list?x=1', signal, { timeoutMs: 1 })).toBe(true);
    router.stuck = true;
    expect(await navigate('/explore', signal, { timeoutMs: 1 })).toBe(false);
    expect(await navigate('/', signal, { timeoutMs: 1 })).toBe(false);
  });

  it('stops waiting at once when it was stopped before', async () => {
    router.stuck = true;
    const stopped = new AbortController();
    stopped.abort();
    await expect(navigate('/explore', stopped.signal)).rejects.toThrow('Aborted');
  });

  it('accepts redirects in navigate_to and reports where the user ended up', async () => {
    router.redirect = '/connections/datasources';
    const tool = buildClientTools({}).find((t) => t.definition.function.name === 'navigate_to')!;
    expect(await tool.run({ path: '/datasources' }, signal)).toEqual({
      text: 'Opened /datasources (the page is /connections/datasources)',
      isError: false,
    });
  });
});

/** The mutation API of whatever dashboard is open: `specs` by uid. */
function liveApi(specs: Record<string, Record<string, unknown>>) {
  const applied: Array<{ spec: any; validate: boolean }> = [];
  return {
    applied,
    getAvailableCommands: () => ['ADD_PANEL', 'GET_SPEC', 'APPLY_SPEC', 'GET_DASHBOARD_INFO'],
    getPayloadSchema: () => null,
    execute: jest.fn(async (m: { type: string; payload: any }): Promise<any> => {
      const uid = router.path.split('/')[2];
      if (m.type === 'GET_SPEC') {
        return specs[uid] ? { success: true, data: { spec: specs[uid] } } : { success: false, error: 'none' };
      }
      if (m.type === 'APPLY_SPEC') {
        applied.push(m.payload);
        specs[uid] = m.payload.spec;
      }
      // A new dashboard ("/dashboard/new") has no uid yet.
      return { success: true, data: { uid: uid === 'new' ? '' : uid } };
    }),
  };
}
const toolOf = (api: ReturnType<typeof liveApi>, name: string) =>
  buildClientTools({ mutationApi: api }).find((t) => t.definition.function.name === name)!;
const answer = (status: number, body: unknown) =>
  jest.fn(async () => ({ ok: status < 400, status, json: async () => body }) as Response);
const specOf = (title: string, panels = 1) =>
  classicToV2({
    title,
    panels: Array.from({ length: panels }, (_, i) => ({
      id: i + 1,
      type: 'stat',
      title: `Panel ${i + 1}`,
      targets: [{ refId: 'A', expr: 'x'.repeat(400) }],
    })),
  }).spec;

describe('dashboard tools', () => {
  beforeEach(() => Object.assign(router, { path: '/d/node-exporter', stuck: false, redirect: '' }));
  const rename = [{ op: 'replace', path: '/title', value: 'New' }];

  it('opens the dashboard with exactly this uid before editing it', async () => {
    const api = liveApi({ 'node-exporter': specOf('Exporter'), node: specOf('Node') });
    global.fetch = answer(200, { dashboard: { title: 'Node', panels: [{ id: 1 }] } });
    const result = await toolOf(api, 'edit_dashboard').run({ uid: 'node', operations: rename }, signal);
    expect(result.isError).toBe(false);
    expect(router.path).toBe('/d/node');
  });

  it('does nothing when the dashboard does not exist', async () => {
    const api = liveApi({ 'node-exporter': specOf('Exporter') });
    global.fetch = answer(404, {});
    for (const name of ['edit_dashboard', 'open_dashboard']) {
      const result = await toolOf(api, name).run({ uid: 'nope', operations: rename }, signal);
      expect(result).toMatchObject({ isError: true, text: expect.stringContaining('no dashboard with uid "nope"') });
    }
    expect(router.path).toBe('/d/node-exporter');
    expect(api.applied).toEqual([]);
  });

  it('does not edit while another dashboard is still the live one', async () => {
    jest.useFakeTimers();
    try {
      const api = liveApi({ 'node-exporter': specOf('Same'), node: specOf('Same') });
      const execute = api.execute.getMockImplementation()!;
      api.execute.mockImplementation(async (m) =>
        m.type === 'GET_DASHBOARD_INFO' ? { success: true, data: { uid: 'node-exporter' } } : execute(m)
      );
      global.fetch = answer(200, { dashboard: { title: 'Same', panels: [{ id: 1 }] } });
      const running = toolOf(api, 'edit_dashboard').run({ uid: 'node', operations: rename }, signal);
      await jest.advanceTimersByTimeAsync(20000);
      expect(await running).toMatchObject({ isError: true, text: expect.stringContaining('did not finish loading') });
      expect(api.applied).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("skips Grafana's check when it would drop parts of the dashboard", async () => {
    const api = liveApi({ 'node-exporter': { ...specOf('Exporter'), prompts: [{ title: 'Why?' }] } });
    await toolOf(api, 'edit_dashboard').run({ operations: rename }, signal);
    expect(api.applied[0]).toMatchObject({ validate: false, spec: { title: 'New', prompts: [{ title: 'Why?' }] } });
  });

  it('says so when nothing was changed', async () => {
    const api = liveApi({ 'node-exporter': specOf('Exporter') });
    const run = (op: object) => toolOf(api, 'edit_dashboard').run({ operations: [op] }, signal);
    expect((await run({ op: 'replace', path: '/title', value: 'Exporter' })).text).toContain('Nothing to change');
    expect(await run({ op: 'add', path: '/panels/id=1/colour', value: 'red' })).toMatchObject({
      isError: true,
      text: expect.stringContaining('/panels/id=1/colour'),
    });
    expect(api.applied).toEqual([]);
  });

  const dashboard = {
    title: 'Fresh',
    panels: [
      { type: 'stat', title: 'a' },
      { id: '7', type: 'stat', title: 'b' },
    ],
  };

  it('creates in the new dashboard, not in an empty one that is still going away', async () => {
    const specs = { 'node-exporter': specOf('Empty', 0), new: specOf('New dashboard', 0) };
    const api = liveApi(specs);
    let asked = 0;
    const execute = api.execute.getMockImplementation()!;
    api.execute.mockImplementation(async (m) => {
      // The old scene answers for a moment after the page changed.
      const old = router.path === '/dashboard/new' && asked < 2;
      if (m.type === 'GET_DASHBOARD_INFO' && old) {
        asked++;
        return { success: true, data: { uid: 'node-exporter' } };
      }
      return old && m.type === 'GET_SPEC'
        ? { success: true, data: { spec: specs['node-exporter'] } }
        : m.type === 'APPLY_SPEC' && old
          ? { success: true }
          : execute(m);
    });
    const result = await toolOf(api, 'create_dashboard').run({ dashboard }, signal);
    expect(result.isError).toBe(false);
    expect(Object.keys(specs.new.elements)).toHaveLength(2);
  });

  it('does not report panels without a numeric id as lost', async () => {
    const api = liveApi({ new: specOf('New dashboard', 0) });
    const result = await toolOf(api, 'create_dashboard').run({ dashboard }, signal);
    expect(result.text).toContain('Applied "Fresh" (a new dashboard, 2 panels');
    expect(result.text).not.toContain('No effect');
  });

  it('says so when the page has nothing of what was applied', async () => {
    const api = liveApi({ new: specOf('New dashboard', 0) });
    const execute = api.execute.getMockImplementation()!;
    api.execute.mockImplementation(async (m) => (m.type === 'APPLY_SPEC' ? { success: true } : execute(m)));
    const result = await toolOf(api, 'create_dashboard').run({ dashboard }, signal);
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('has no panels') });
  });

  it('refuses to create over an unsaved new dashboard, and names it', async () => {
    router.path = '/dashboard/new';
    const api = liveApi({ new: specOf('Draft') });
    const result = await toolOf(api, 'create_dashboard').run({ dashboard }, signal);
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('"Draft", is already open') });
    expect(api.applied).toEqual([]);
  });

  it("knows a new dashboard the user started from one with only Grafana's own parts", () => {
    const spec = { ...specOf('Draft', 0) };
    const filters = (list: object[]) => ({ kind: 'AdhocVariable', spec: { name: 'f', filters: list } });
    const groupBy = (value: unknown) => ({ kind: 'GroupByVariable', spec: { name: 'g', current: { value } } });
    expect(hasOwnContent(spec)).toBe(false);
    expect(hasOwnContent({ ...spec, variables: [filters([]), groupBy([]), groupBy('')] })).toBe(false);
    expect(hasOwnContent({ ...spec, variables: [filters([{ key: 'a' }])] })).toBe(true);
    expect(hasOwnContent({ ...spec, variables: [{ kind: 'CustomVariable', spec: { name: 'c' } }] })).toBe(true);
    expect(hasOwnContent({ ...spec, links: [{ title: 'l' }] })).toBe(true);
    expect(hasOwnContent({ ...spec, annotations: [...spec.annotations, { spec: { name: 'a' } }] })).toBe(true);
    expect(hasOwnContent(specOf('Draft'))).toBe(true);
  });

  it('refuses the whole JSON of another dashboard than the open one, unless told where it goes', async () => {
    const api = liveApi({ 'node-exporter': specOf('Exporter') });
    const edit = (args: object) => toolOf(api, 'edit_dashboard').run({ ...args }, signal);
    const other = { ...dashboard, uid: 'node' };
    const refused = await edit({ dashboard: other });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/"node".*"node-exporter" is open/);
    expect(api.applied).toEqual([]);
    expect((await edit({ dashboard: other, uid: 'node-exporter' })).text).toContain('(uid node-exporter, 2 panels');
    expect((await edit({ dashboard: { ...other, uid: 'node-exporter', title: 'Same' } })).isError).toBe(false);
  });

  it('ends the wait for panel errors when stopped, and still reports the change', async () => {
    const api = liveApi({ 'node-exporter': specOf('Exporter') });
    api.getAvailableCommands = () => ['ADD_PANEL', 'GET_SPEC', 'APPLY_SPEC', 'GET_PANEL_ERRORS'];
    const stop = new AbortController();
    const running = toolOf(api, 'edit_dashboard').run({ operations: rename }, stop.signal);
    setTimeout(() => stop.abort(), 20);
    const start = Date.now();
    expect(await running).toMatchObject({ isError: false, text: expect.stringContaining('Applied "New"') });
    expect(Date.now() - start).toBeLessThan(1500);
  });

  it('tells panel errors from panels that are fine, empty or still loading', () => {
    const spec = specOf('x', 2);
    const none = { errors: [], noDataPanels: [], panelsChecked: 2, uncheckedPanels: [] };
    expect(panelReport(none, spec)).toEqual(['No panel errors reported.']);
    expect(
      panelReport(
        {
          errors: [{ element: 'panel-1', title: 'Panel 1', errors: [{ source: 'query', message: 'bad query' }] }],
          noDataPanels: [{ element: 'panel-2', title: 'Panel 2' }],
          uncheckedPanels: [{ element: 'panel-2', reason: 'loading' }],
        },
        spec
      )
    ).toEqual([
      'Panel errors (fix them with edit_dashboard): 1 "Panel 1": bad query.',
      'Panels without data in this time range: 2 "Panel 2".',
      'Not checked, because they haven\'t finished loading: 2 "Panel 2".',
    ]);
  });

  it('shows a large dashboard as an outline and its panels on request', async () => {
    const api = liveApi({ 'node-exporter': specOf('Exporter', 60) });
    const read = (args = {}) => toolOf(api, 'get_current').run(args, signal);
    const whole = await read();
    expect(whole.text.length).toBeLessThan(20000);
    expect(JSON.parse(whole.text).dashboard.panels).toHaveLength(60);
    expect(JSON.parse((await read({ panel_ids: [60] })).text).panels[0].targets[0].expr).toHaveLength(400);
    expect(JSON.parse((await read({ path: '/panels/id=2/title' })).text).value).toBe('Panel 2');
    expect((await read({ path: '/panels/id=99' })).isError).toBe(true);
    const outline = JSON.parse(whole.text).dashboard;
    expect((await toolOf(api, 'edit_dashboard').run({ dashboard: outline }, signal)).isError).toBe(true);
    expect(api.applied).toEqual([]);
  });
});

describe('alerting arguments', () => {
  it("keeps a rule's grouping, timings and mute timings when the contact point changes", () => {
    const current = {
      contactPoints: {
        grafana: { selectedContactPoint: 'a', overrideGrouping: true, groupBy: ['x'], muteTimeIntervals: ['night'] },
      },
    };
    expect(ruleFormChanges({ contact_point: 'b' }, current).contactPoints).toMatchObject({
      grafana: { selectedContactPoint: 'b', overrideGrouping: true, groupBy: ['x'], muteTimeIntervals: ['night'] },
    });
  });

  it('refuses integrations that do not exist, and accepts an index sent as text', () => {
    const items = [{ type: 'webhook', settings: { url: 'u' } }];
    expect(() => mergeIntegrations(items, [{ index: 1, settings: {} }])).toThrow('Existing ones: 0 (webhook)');
    expect(() => mergeIntegrations(items, [{ remove: true }])).toThrow('give its index');
    expect(mergeIntegrations(items, [{ index: '0', settings: { url: 'v' } }])).toMatchObject([
      { settings: { url: 'v' } },
    ]);
  });

  it('refuses silence times it cannot read', () => {
    expect(() => silenceChanges({ duration: 'a while' })).toThrow("can't be read");
    expect(() => silenceChanges({ ends_at: 'tomorrow-ish' })).toThrow('is not a date');
    expect(() => silenceChanges({ starts_at: '2026-01-02T00:00:00Z', ends_at: '2026-01-01T00:00:00Z' })).toThrow();
    expect(silenceChanges({ starts_at: '2026-01-02T00:00:00Z', duration: '30 min' })).toEqual({
      startsAt: '2026-01-02T00:00:00.000Z',
      endsAt: '2026-01-02T00:30:00.000Z',
      duration: '30m',
    });
  });

  it('checks that a form kept what was filled in, whatever it adds itself', () => {
    expect(holds([{ __id: '1', type: 'email' }], [{ type: 'email' }])).toBe(true);
    expect(holds([{ type: 'email' }, {}], [{ type: 'email' }])).toBe(false);
    expect(holds({ name: '' }, { name: 'x' })).toBe(false);
  });

  it('puts secrets where the form saves them from, and clears the mark of the one they replace', () => {
    const items = [
      { type: 'webhook', settings: { url: 'u' }, secureFields: { password: true, 'tlsConfig.clientKey': true } },
    ];
    const [edited] = mergeIntegrations(items, [{ index: 0, secure_settings: { password: 'new' } }]);
    expect(edited.settings).toEqual({ url: 'u', password: 'new' });
    expect(edited.secureFields).toEqual({ password: '', 'tlsConfig.clientKey': true });
    // A path or an object, and also when the model puts the secret in `settings`.
    for (const change of [
      { secure_settings: { 'tlsConfig.clientKey': 'k' } },
      { secure_settings: { tlsConfig: { clientKey: 'k' } } },
      { settings: { tlsConfig: { clientKey: 'k' } } },
    ]) {
      const [nested] = mergeIntegrations(items, [{ index: 0, ...change }]);
      expect(nested.settings).toEqual({ url: 'u', tlsConfig: { clientKey: 'k' } });
      expect(nested.secureFields).toEqual({ password: true, 'tlsConfig.clientKey': '' });
    }
    expect(mergeIntegrations([], [{ type: 'telegram', secure_settings: { bottoken: 't' } }])[0]).toMatchObject({
      settings: { bottoken: 't' },
    });
    expect(items[0].secureFields.password).toBe(true);
  });

  it('keeps saved secrets the model only saw as redacted', () => {
    const items = [
      {
        type: 'webhook',
        settings: { url: 'u', username: 'n' },
        secureFields: { password: true, 'http_config.oauth2.client_secret': true },
      },
    ];
    const seen = {
      url: 'new',
      username: 'n',
      password: '[REDACTED]',
      http_config: { oauth2: { client_id: 'i', client_secret: '[REDACTED]' } },
    };
    const [edited] = mergeIntegrations(items, [
      { index: 0, settings: seen, secure_settings: { password: '[REDACTED]' } },
    ]);
    expect(edited.settings).toEqual({ url: 'new', username: 'n', http_config: { oauth2: { client_id: 'i' } } });
    expect(edited.secureFields).toEqual(items[0].secureFields);
  });

  it('merges nested settings, so what is not mentioned stays', () => {
    const oauth2 = { client_id: 'i', client_secret: 'typed', token_url: 'old', scopes: ['a', 'b'] };
    const items = [{ type: 'webhook', settings: { url: 'u', http_config: { oauth2 } }, secureFields: {} }];
    const change = (settings: object) => mergeIntegrations(items, [{ index: 0, settings }])[0].settings;
    expect(change({ http_config: { oauth2: { token_url: 'new', scopes: ['c'] } } })).toEqual({
      url: 'u',
      http_config: { oauth2: { ...oauth2, token_url: 'new', scopes: ['c'] } },
    });
    expect(change({ url: null }).url).toBeNull();
    expect(items[0].settings.http_config.oauth2).toEqual(oauth2);
    expect(() => change(JSON.parse('{"a": {"__proto__": {"x": 1}}}'))).toThrow('Invalid setting');
  });

  it('leaves out integrations deleted in the form, and keeps the numbers of the others', () => {
    const items = [
      { type: 'slack', settings: {}, __deleted: true },
      { type: 'slack', settings: { recipient: '#ops' } },
    ];
    expect(() => mergeIntegrations(items, [{ index: 0, settings: {} }])).toThrow('Existing ones: 1 (slack)');
    const out = mergeIntegrations(items, [{ index: 1, settings: { recipient: '#dev' } }]);
    expect(out).toMatchObject([{ __deleted: true }, { settings: { recipient: '#dev' } }]);
  });

  it('says which integrations a change is about, without their secrets', () => {
    const items = [
      { type: 'telegram', settings: { bottoken: 'secret', chatid: '12' } },
      { type: 'email', settings: { addresses: 'a@b.c' } },
    ];
    expect(changedIntegrations(items, [{ index: '0' }, { index: 1, remove: true }, { type: 'slack' }])).toBe(
      'changed 0 (telegram, chatid was 12); removed 1 (email, addresses was a@b.c); added slack'
    );
  });

  it('starts empty when an integration gets another type', () => {
    const items = [{ type: 'webhook', settings: { url: 'u' }, secureFields: { password: true } }];
    expect(mergeIntegrations(items, [{ index: 0, type: 'email', settings: { addresses: 'a' } }])[0]).toMatchObject({
      type: 'email',
      settings: { addresses: 'a' },
      secureFields: {},
    });
  });

  it('never shows secrets that are filled in but not saved yet', () => {
    const item = {
      settings: { url: 'u', slackurl: 's', password: 'p', oauth2: { client_secret: 'c', token_url: 'https://t' } },
      secureFields: { bottoken: true, slackurl: '' },
    };
    expect(splitSecrets(item)).toEqual({
      settings: { url: 'u', oauth2: { token_url: 'https://t' } },
      secrets: ['bottoken', 'slackurl', 'password', 'oauth2.client_secret'],
    });
    // A Slack address typed into the form is a secret before Grafana says so.
    const settings = { url: 'https://hooks.example/T0/B0', recipient: '#ops' };
    expect(splitSecrets({ type: 'slack', settings })).toEqual({ settings: { recipient: '#ops' }, secrets: ['url'] });
    expect(splitSecrets({ type: 'webhook', settings }).settings).toEqual(settings);
    expect(splitSecrets({ type: 'pushover', settings: { apiToken: 't', userKey: 'k', device: 'd' } })).toEqual({
      settings: { device: 'd' },
      secrets: ['apiToken', 'userKey'],
    });
  });

  it("keeps the negation of matchers in Alertmanager's own format", () => {
    const m = (isEqual: boolean | undefined, isRegex: boolean) => ({ name: 'env', value: 'prod', isEqual, isRegex });
    const matchers = [m(false, false), m(false, true), m(true, false), m(true, true), m(undefined, false)];
    expect(silenceChanges({ matchers }).matchers.map((x: any) => x.operator)).toEqual(['!=', '!~', '=', '=~', '=']);
  });

  it('goes from one contact point to another through their list, or Grafana shows the first one again', async () => {
    const open = buildClientTools({}).find((t) => t.definition.function.name === 'open_contact_point')!;
    global.fetch = answer(200, { items: [{ metadata: { name: 'id-b' }, spec: { title: 'b' } }] });
    const pushed = jest.mocked(locationService.push);
    const form = '/alerting/notifications/receivers/id-b/edit?alertmanager=grafana';
    router.path = '/alerting/notifications/receivers/id-a/edit';
    pushed.mockClear();
    await open.run({ name: 'b' }, signal);
    expect(pushed.mock.calls).toEqual([['/alerting/notifications'], [form]]);
    router.path = '/d/abc';
    pushed.mockClear();
    await open.run({ name: 'b' }, signal);
    expect(pushed.mock.calls).toEqual([[form]]);
  });

  it("looks for contact points in the user's organization, and tells a refusal from a wrong name", async () => {
    const open = buildClientTools({}).find((t) => t.definition.function.name === 'open_contact_point')!;
    const fetched = answer(200, { items: [] });
    global.fetch = fetched;
    expect((await open.run({ name: 'x' }, signal)).text).toContain('No contact point named "x"');
    expect(String((fetched.mock.calls as unknown[][])[0][0])).toContain('/namespaces/org-7/receivers');
    global.fetch = answer(403, {});
    expect((await open.run({ name: 'x' }, signal)).text).toContain("isn't allowed");
  });
});
