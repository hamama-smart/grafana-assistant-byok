// Calls every assistant tool through the dev-only window.__assistantTools hook
// and checks the result (see dev/compat-test.sh). Exit code 1 if any check fails.
//   node dev/compat-test.mjs <version> <datasourceUid> <dashboardUid> <ruleUid> <silenceId>
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../package.json', import.meta.url));
const { chromium } = require('playwright');

const [version, ds, dash, rule, silence, provisioned] = process.argv.slice(2);
const prefix = process.env.SUBPATH_PREFIX ?? '';
const base = process.env.GRAFANA_URL ?? 'http://127.0.0.1:3100';
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));
await page.goto(`${base}/login`);
await page.fill('input[name="user"]', 'admin');
await page.fill('input[name="password"]', 'admin');
await page.click('button[type="submit"]');
// admin/admin: Grafana asks for a new password on the login page; skip it.
await page
  .getByRole('button', { name: /^skip$/i })
  .click({ timeout: 8000 })
  .catch(() => {});
await page.waitForURL((u) => !u.pathname.startsWith('/login'));

const results = [];
const check = (name, ok, detail = '') => results.push({ name, ok: Boolean(ok), detail: String(detail).slice(0, 160) });
const api = (p) => page.evaluate(async (u) => (await fetch(u)).json(), `${prefix}${p}`);
// Runs a tool; while it runs, answers Grafana's "Unsaved changes" dialog with
// Discard, as a user would (tools wait for the page to really change).
let discarded = 0;
const run = async (tool, args = {}) => {
  await page.evaluate(
    ([t, a]) => {
      window.__compat = { done: false };
      window.__assistantTools.run(t, a).then(
        (r) => (window.__compat = { done: true, r }),
        (e) => (window.__compat = { done: true, r: { text: String(e), isError: true } })
      );
    },
    [tool, args]
  );
  for (let i = 0; i < 600; i++) {
    const state = await page.evaluate(() => window.__compat);
    if (state.done) {
      await page.waitForTimeout(800);
      return state.r;
    }
    const discard = page.getByRole('button', { name: /^discard/i });
    if (await discard.count()) {
      await discard
        .first()
        .click()
        .catch(() => {});
      discarded++;
    }
    await page.waitForTimeout(250);
  }
  return { text: 'timed out', isError: true };
};
const formValues = () =>
  page.evaluate(() => {
    for (const form of document.querySelectorAll('form')) {
      const key = Object.keys(form).find((k) => k.startsWith('__reactFiber$'));
      let f = form[key];
      for (let d = 0; f && d < 200; d++, f = f.return) {
        for (const v of [f.memoizedProps?.value, f.memoizedProps]) {
          if (v?.getValues && v?.setValue && v?.control) {
            return v.getValues();
          }
        }
      }
    }
    return null;
  });
const path = () => new URL(page.url()).pathname.slice(prefix.length);

// --- dashboards with everything classic JSON has no place for ---------------
// An edit must leave all of it as it was (see src/assistant/dashboardEdit.ts).
const admin = async (method, p, body) => {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Basic ${btoa('admin:admin')}`,
      'X-Disable-Provenance': 'true',
    },
    body: body && JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`${method} ${p}: ${res.status} ${await res.text()}`);
  }
  return res.json();
};
const testdata = (spec = { scenarioId: 'random_walk' }) => ({
  kind: 'DataQuery',
  group: 'grafana-testdata-datasource',
  version: 'v0',
  datasource: { name: ds },
  spec,
});
const v2Panel = (id, title, transformations = []) => ({
  kind: 'Panel',
  spec: {
    id,
    title,
    description: '',
    links: [],
    data: {
      kind: 'QueryGroup',
      spec: {
        queries: [{ kind: 'PanelQuery', spec: { refId: 'A', hidden: false, query: testdata() } }],
        transformations,
        queryOptions: { maxDataPoints: 50 },
      },
    },
    vizConfig: {
      kind: 'VizConfig',
      group: 'timeseries',
      version: '',
      spec: { options: {}, fieldConfig: { defaults: { unit: 'short' }, overrides: [] } },
    },
  },
});
const place = (name, y, extra = {}) => ({
  kind: 'GridLayoutItem',
  spec: { x: 0, y, width: 12, height: 6, element: { kind: 'ElementReference', name }, ...extra },
});
const autoPlace = (name) => ({ kind: 'AutoGridLayoutItem', spec: { element: { kind: 'ElementReference', name } } });
const repeat = { mode: 'variable', value: 'host' };
const onlyIfA = {
  kind: 'ConditionalRenderingGroup',
  spec: {
    visibility: 'show',
    condition: 'and',
    items: [{ kind: 'ConditionalRenderingVariable', spec: { variable: 'host', operator: 'notEquals', value: 'zzz' } }],
  },
};
const variableBase = { hide: 'dontHide', skipUrlSync: false };
const v2Spec = (title, elements, layout) => ({
  title,
  description: '',
  tags: ['compat'],
  editable: true,
  cursorSync: 'Crosshair',
  liveNow: false,
  preload: true,
  links: [],
  timeSettings: {
    from: 'now-1h',
    to: 'now',
    timezone: 'utc',
    autoRefresh: '',
    autoRefreshIntervals: ['30s', '7m'],
    hideTimepicker: false,
    fiscalYearStartMonth: 2,
    weekStart: 'monday',
    nowDelay: '1m',
  },
  annotations: [
    {
      kind: 'AnnotationQuery',
      spec: {
        name: 'Deploys',
        enable: true,
        hide: false,
        iconColor: 'purple',
        query: testdata({ scenarioId: 'annotations', lines: 3 }),
      },
    },
  ],
  variables: [
    {
      kind: 'CustomVariable',
      spec: {
        ...variableBase,
        name: 'host',
        query: 'a,b',
        current: { text: ['a', 'b'], value: ['a', 'b'] },
        options: [],
        multi: true,
        includeAll: true,
        allowCustomValue: false,
      },
    },
    {
      kind: 'AdhocVariable',
      group: 'grafana-testdata-datasource',
      datasource: { name: ds },
      spec: {
        ...variableBase,
        name: 'filters',
        baseFilters: [],
        filters: [{ key: 'a', operator: '=', value: 'b' }],
        defaultKeys: [],
        allowCustomValue: true,
      },
    },
    {
      kind: 'SwitchVariable',
      spec: { ...variableBase, name: 'details', current: 'on', enabledValue: 'on', disabledValue: 'off' },
    },
  ],
  elements,
  layout,
});
const saveV2 = (uid, spec) =>
  admin('POST', '/apis/dashboard.grafana.app/v2/namespaces/default/dashboards', {
    apiVersion: 'dashboard.grafana.app/v2',
    kind: 'Dashboard',
    metadata: { name: uid },
    spec,
  });
const shared = (
  await admin('POST', '/api/library-elements', {
    name: 'Compat library panel',
    kind: 1,
    model: {
      type: 'timeseries',
      title: 'Shared',
      datasource: { type: 'grafana-testdata-datasource', uid: ds },
      targets: [{ refId: 'A', scenarioId: 'random_walk' }],
    },
  })
).result;
const library = {
  kind: 'LibraryPanel',
  spec: { id: 2, title: 'Shared', libraryPanel: { uid: shared.uid, name: shared.name } },
};
const reduce = [
  { kind: 'Transformation', group: 'reduce', spec: { disabled: true, options: { reducers: ['max'] } } },
  { kind: 'Transformation', group: 'limit', spec: { disabled: true, options: { limitField: 5 } } },
];
const row = (title, items, extra = {}) => ({
  kind: 'RowsLayoutRow',
  spec: { title, collapse: false, ...extra, layout: { kind: 'GridLayout', spec: { items } } },
});
// The uids start with the first dashboard's, which must not be taken for it.
await saveV2(
  `${dash}-rows`,
  v2Spec(
    'Compat rows',
    { 'panel-1': v2Panel(1, 'Repeated', reduce), 'panel-2': library, 'panel-3': v2Panel(3, 'Plain') },
    {
      kind: 'RowsLayout',
      spec: {
        rows: [
          row('First', [
            place('panel-1', 0, { repeat: { ...repeat, direction: 'h', maxPerRow: 2 } }),
            place('panel-2', 6),
          ]),
          row('Host $host', [place('panel-3', 0)], { repeat, conditionalRendering: onlyIfA }),
        ],
      },
    }
  )
);
await saveV2(
  `${dash}-tabs`,
  v2Spec(
    'Compat tabs',
    { 'panel-1': v2Panel(1, 'In a tab'), 'panel-2': library, 'panel-3': v2Panel(3, 'Automatic') },
    {
      kind: 'TabsLayout',
      spec: {
        tabs: [
          {
            kind: 'TabsLayoutTab',
            spec: { title: 'One', layout: { kind: 'GridLayout', spec: { items: [place('panel-1', 0)] } } },
          },
          {
            kind: 'TabsLayoutTab',
            spec: {
              title: 'Two',
              conditionalRendering: onlyIfA,
              layout: {
                kind: 'AutoGridLayout',
                spec: {
                  columnWidthMode: 'wide',
                  rowHeightMode: 'short',
                  maxColumnCount: 2,
                  items: [autoPlace('panel-2'), autoPlace('panel-3')],
                },
              },
            },
          },
        ],
      },
    }
  )
);
const many = Array.from({ length: 60 }, (_, i) => i + 1);
await saveV2(`${dash}-large`, {
  ...v2Spec('Compat large', Object.fromEntries(many.map((i) => [`panel-${i}`, v2Panel(i, `Panel ${i}`)])), {
    kind: 'GridLayout',
    spec: { items: many.map((i) => place(`panel-${i}`, (i - 1) * 6)) },
  }),
  // As by default: panels are drawn only once they are on the screen.
  preload: false,
});
await saveV2(`${dash}-empty`, v2Spec('Compat empty', {}, { kind: 'GridLayout', spec: { items: [] } }));
await admin('POST', '/api/v1/provisioning/contact-points', {
  name: 'Compat secret',
  type: 'webhook',
  settings: { url: 'http://127.0.0.1:9/compat', username: 'compat', password: 'old-secret' },
});
// A model that accepts images, so look_at_dashboard is offered (it is never called).
await admin('POST', '/api/plugins/grafana-assistant-app/settings', {
  enabled: true,
  pinned: true,
  jsonData: { models: [{ id: 'compat', label: 'Compat', reasoning: false, vision: true }], defaultModel: 'compat' },
});
/** The open dashboard as Grafana would save it, unsaved changes included (keys sorted). */
const liveSpec = () =>
  page.evaluate(() => {
    const sort = (v) =>
      Array.isArray(v)
        ? v.map(sort)
        : v && typeof v === 'object'
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, sort(v[k])])
            )
          : v;
    return sort(JSON.parse(JSON.stringify(window.__grafanaSceneContext.getSaveModel())));
  });
/** Where two specs differ, as short paths. */
const differences = (a, b, at = '') => {
  if (JSON.stringify(a) === JSON.stringify(b)) {
    return [];
  }
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') {
    return [`${at}: ${JSON.stringify(a)?.slice(0, 60)} -> ${JSON.stringify(b)?.slice(0, 60)}`];
  }
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) => differences(a[k], b[k], `${at}/${k}`));
};

// Saved state before.
const before = {
  dashVersion: (await api(`/api/dashboards/uid/${dash}`)).dashboard.version,
  rule: JSON.stringify(await api(`/api/v1/provisioning/alert-rules/${rule}`), ['for', 'labels', 'title']),
  contactPoints: JSON.stringify(
    (await api('/api/v1/provisioning/contact-points')).map((c) => [c.name, c.disableResolveMessage])
  ),
  silence: (await api(`/api/alertmanager/grafana/api/v2/silence/${silence}`)).comment,
  dashboards: (await api('/api/search?type=dash-db')).length,
  rules: (await api('/api/v1/provisioning/alert-rules')).length,
};

// Open the side chat on a dashboard (mounts the tools hook): an empty one, loaded
// just now, which create_dashboard must not take for the new one.
await page.goto(`${base}/d/${dash}-empty`);
await page.waitForTimeout(3000);
await page
  .getByRole('button', { name: /Grafana Assistant/ })
  .first()
  .click();
const hooked = await page
  .waitForFunction(() => window.__assistantTools?.names?.length > 0, null, { timeout: 30000 })
  .then(() => true)
  .catch(() => false);
check('side chat + tools load', hooked);
if (!hooked) {
  console.log(JSON.stringify({ version, results, pageErrors }, null, 1));
  process.exit(1);
}
// Offered once the model (which accepts images) is known.
await page
  .waitForFunction(() => window.__assistantTools.names.includes('look_at_dashboard'), null, { timeout: 10000 })
  .catch(() => {});
const names = await page.evaluate(() => window.__assistantTools.names);
const expected = [
  'get_current',
  'open_dashboard',
  'create_dashboard',
  'edit_dashboard',
  'open_alert_rule',
  'create_alert_rule',
  'edit_alert_rule',
  'open_contact_point',
  'create_contact_point',
  'edit_contact_point',
  'open_silence',
  'create_silence',
  'edit_silence',
  'open_explore',
  'open_notification_policies',
  'look_at_dashboard',
];
check(
  'all tools offered',
  expected.every((n) => names.includes(n)),
  expected.filter((n) => !names.includes(n)).join(',')
);

const noIds = (name) => ({
  title: name,
  panels: ['First', 'Second'].map((title) => ({
    type: 'timeseries',
    title,
    datasource: { type: 'grafana-testdata-datasource', uid: ds },
    targets: [{ refId: 'A', scenarioId: 'random_walk' }],
  })),
});
const liveTitles = async () => Object.values((await liveSpec()).elements).map((e) => e.spec.title);
let r = await run('create_dashboard', { dashboard: noIds('From empty') });
let shownTitles = await liveTitles();
check(
  'create_dashboard from an empty dashboard, with panels that have no ids',
  !r.isError &&
    path().startsWith('/dashboard/new') &&
    shownTitles.join() === 'First,Second' &&
    !/No effect/.test(r.text),
  `${path()} ${shownTitles} ${r.text}`
);
check('a dashboard without errors is not reported with panel errors', !/Panel errors/.test(r.text), r.text);
r = await run('create_dashboard', { dashboard: noIds('Second one') });
shownTitles = (await liveSpec()).title;
check(
  'create_dashboard refuses to replace an unsaved new dashboard',
  r.isError && /"From empty", is already open/.test(r.text) && shownTitles === 'From empty',
  `${shownTitles} ${r.text}`
);
await run('open_dashboard', { uid: dash });
r = await run('get_current');
/** A tool's answer as JSON; empty when it is an error or cut off, so the check fails instead of the script. */
const json = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
};
let cur = json(r.text);
check('get_current: dashboard', cur.kind === 'dashboard' && cur.dashboard?.panels?.[0]?.title === 'Walk', r.text);

r = await run('edit_dashboard', {
  operations: [{ op: 'replace', path: '/panels/id=1/title', value: 'Walk (edited)' }],
});
const titles = await page
  .locator('[data-testid^="data-testid Panel header"]')
  .evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')));
check('edit_dashboard (patch)', !r.isError && titles.some((t) => t.endsWith('Walk (edited)')), r.text);

r = await run('open_dashboard', { uid: dash });
check('open_dashboard', !r.isError && path().startsWith(`/d/${dash}`), path());

// Dashboards whose uid only starts the same are other dashboards.
r = await run('open_dashboard', { uid: `${dash}-rows` });
check('open_dashboard: another uid with the same start', !r.isError && path().startsWith(`/d/${dash}-rows`), r.text);
r = await run('open_dashboard', { uid: `${dash}-nope` });
check('open_dashboard: unknown uid', r.isError && /no dashboard with uid/i.test(r.text), r.text);

// Small edits: only what was asked changes in the dashboard Grafana would save.
const editOnly = async (name, uid, operations, expected) => {
  await run('open_dashboard', { uid });
  await page.waitForTimeout(1500);
  const old = await liveSpec();
  const result = await run('edit_dashboard', { operations });
  const diff = differences(old, await liveSpec());
  check(
    name,
    !result.isError && diff.length === expected.length && expected.every((e) => diff.some((d) => d.startsWith(e))),
    `${result.text} | ${diff.join(' ; ')}`
  );
  return old;
};
const title = (id, value) => ({ op: 'replace', path: `/panels/id=${id}/title`, value });
const rowsSpec = await editOnly(
  'edit keeps the library panel, repeats, show/hide rules, variables, annotation and time settings',
  `${dash}-rows`,
  [title(3, 'Renamed')],
  ['/elements/panel-3/spec/title']
);
check(
  '(that dashboard really has them)',
  rowsSpec.elements['panel-2'].kind === 'LibraryPanel' &&
    rowsSpec.layout.spec.rows[0].spec.layout.spec.items[0].spec.repeat?.value === 'host' &&
    rowsSpec.layout.spec.rows[1].spec.repeat?.value === 'host' &&
    rowsSpec.layout.spec.rows[1].spec.conditionalRendering &&
    ['AdhocVariable', 'SwitchVariable'].every((k) => rowsSpec.variables.some((x) => x.kind === k)) &&
    rowsSpec.annotations.some((a) => a.spec.name === 'Deploys') &&
    rowsSpec.timeSettings.weekStart === 'monday' &&
    rowsSpec.elements['panel-1'].spec.data.spec.transformations.length === 2,
  JSON.stringify(rowsSpec)
);
const firstItem = '/layout/spec/rows/0/spec/layout/spec/items/0/spec';
await editOnly(
  'edit resizes a repeated panel and changes a panel with transformations',
  `${dash}-rows`,
  [
    { op: 'replace', path: '/panels/id=1/gridPos/h', value: 5 },
    { op: 'replace', path: '/panels/id=1/fieldConfig/defaults/unit', value: 'percent' },
  ],
  [`${firstItem}/height`, '/elements/panel-1/spec/vizConfig/spec/fieldConfig/defaults/unit']
);
await editOnly(
  'edit keeps tabs and auto grid',
  `${dash}-tabs`,
  [title(1, 'Renamed')],
  ['/elements/panel-1/spec/title']
);
r = await run('edit_dashboard', {
  operations: [{ op: 'add', path: '/panels/id=1/gridPos', value: { x: 0, y: 0, w: 6, h: 4 } }],
});
check('edit refuses gridPos in a dashboard with tabs', r.isError && /layout/.test(r.text), r.text);
r = await run('edit_dashboard', {
  operations: [
    { op: 'add', path: '/panels/-', value: { id: 9, type: 'text', title: 'Added', options: { content: 'x' } } },
    { op: 'add', path: '/layout/spec/tabs/1/spec/layout/spec/items/-', value: autoPlace('panel-9') },
  ],
});
let live = await liveSpec();
check(
  'edit adds a panel to a tab',
  !r.isError && live.elements['panel-9'] && live.layout.spec.tabs?.[1].spec.layout.spec.items.length === 3,
  r.text
);

await run('open_dashboard', { uid: `${dash}-rows` });
r = await run('edit_dashboard', {
  operations: [
    {
      op: 'add',
      path: '/annotations/list/-',
      value: {
        name: 'Restarts',
        datasource: { type: 'grafana-testdata-datasource', uid: ds },
        target: { scenarioId: 'annotations', lines: 1 },
      },
    },
    { op: 'remove', path: '/templating/list/name=details' },
    { op: 'add', path: '/templating/list/-', value: { type: 'constant', name: 'env', query: 'prod' } },
    { op: 'add', path: '/panels/id=3/transformations/-', value: { id: 'limit', options: { limitField: 9 } } },
    { op: 'remove', path: '/panels/id=2' },
  ],
});
live = await liveSpec();
check(
  'edit adds an annotation, variable and transformation, and removes a variable and a panel',
  !r.isError &&
    live.annotations.some((a) => a.spec.name === 'Restarts' && a.spec.query.spec.lines === 1) &&
    live.annotations.some((a) => a.spec.name === 'Deploys') &&
    live.variables.map((x) => x.spec.name).join() === 'host,filters,env' &&
    live.elements['panel-3'].spec.data.spec.transformations[0]?.group === 'limit' &&
    !live.elements['panel-2'] &&
    /Removed panel: 2 "Shared"/.test(r.text) &&
    /Removed variables: details/.test(r.text),
  r.text
);

await run('open_dashboard', { uid: dash });
r = await run('edit_dashboard', {
  operations: [
    { op: 'replace', path: '/panels/id=1/datasource', value: { type: 'datasource', uid: '-- Mixed --' } },
    {
      op: 'add',
      path: '/panels/id=1/targets/-',
      value: { refId: 'B', datasource: { type: 'grafana', uid: '-- Grafana --' }, queryType: 'randomWalk' },
    },
  ],
});
const sources = (await liveSpec()).elements['panel-1'].spec.data.spec.queries.map((q) => q.spec.query.datasource?.name);
check('edit makes a panel mixed without touching its first query', sources.join() === `${ds},-- Grafana --`, sources);

// Every row is in the picture, not only the first.
await run('open_dashboard', { uid: `${dash}-rows` });
r = await run('look_at_dashboard');
const rowsImage = r.image;
const rowsSize = Number(r.text.match(/×(\d+) px/)?.[1]);
const rowsSpan = await page.evaluate(() => {
  const boxes = [...document.querySelectorAll('[data-viz-panel-key]')].map((el) => el.getBoundingClientRect());
  return Math.max(...boxes.map((b) => b.bottom)) - Math.min(...boxes.map((b) => b.top));
});
check(
  'look_at_dashboard: all rows',
  !r.isError && rowsSpan > 700 && rowsSize >= rowsSpan,
  `${r.text} panels span ${rowsSpan} px`
);
if (process.env.SHOTS && rowsImage) {
  writeFileSync(`${process.env.SHOTS}/rows.jpg`, Buffer.from(rowsImage.split(',')[1], 'base64'));
}

await run('open_dashboard', { uid: `${dash}-large` });
r = await run('get_current');
cur = json(r.text);
check(
  'get_current: outline of a large dashboard',
  r.text.length < 20000 && cur.dashboard?.panels?.length === 60,
  r.text
);
r = await run('get_current', { panel_ids: [60] });
check('get_current: one panel in full', json(r.text).panels?.[0]?.targets?.length === 1, r.text);

r = await run('look_at_dashboard', { panel: '60' });
check('look_at_dashboard: a panel far down', !r.isError && /\(id 60\)/.test(r.text) && r.image, r.text);

// Works under a sub-path too, and splits tall dashboards into readable parts.
r = await run('look_at_dashboard', { part: 2 });
const size = await page.evaluate(async (src) => {
  const img = new Image();
  img.src = src;
  await img.decode().catch(() => {});
  return { width: img.width, height: img.height };
}, r.image ?? '');
check(
  'look_at_dashboard: part of a tall dashboard',
  !r.isError && /part 2 of/.test(r.text) && /60 panels|panels\)/.test(r.text) && size.height > 0 && size.height <= 1500,
  `${r.text} ${JSON.stringify(size)}`
);
if (process.env.SHOTS && r.image) {
  writeFileSync(`${process.env.SHOTS}/part2.jpg`, Buffer.from(r.image.split(',')[1], 'base64'));
}
await run('open_dashboard', { uid: dash });
r = await run('look_at_dashboard', { panel: 'Walk' });
check('look_at_dashboard: one panel', !r.isError && /panel "Walk"/.test(r.text) && r.image, r.text);

r = await run('create_dashboard', {
  dashboard: {
    title: 'Compat new',
    time: { from: 'now-6h', to: 'now' },
    panels: [
      {
        id: 1,
        type: 'timeseries',
        title: 'New walk',
        gridPos: { x: 0, y: 0, w: 12, h: 8 },
        datasource: { type: 'grafana-testdata-datasource', uid: ds },
        targets: [{ refId: 'A', scenarioId: 'random_walk' }],
      },
    ],
  },
});
const newPanels = await page.locator('[data-viz-panel-key]').count();
check(
  'create_dashboard',
  !r.isError && path().startsWith('/dashboard/new') && newPanels === 1,
  `${path()} panels=${newPanels} ${r.text}`
);

r = await run('open_alert_rule', { uid: rule });
await page.waitForTimeout(1500);
cur = json((await run('get_current')).text);
check(
  'open_alert_rule + get_current (view)',
  !r.isError &&
    path().includes(`/alerting/grafana/${rule}/view`) &&
    cur.kind === 'alert_rule' &&
    cur.rule?.title === 'Compat rule',
  path()
);

const ruleData = JSON.parse(
  before.rule ? JSON.stringify((await api(`/api/v1/provisioning/alert-rules/${rule}`)).data) : '[]'
);
r = await run('create_alert_rule', {
  title: 'Compat new rule',
  data: ruleData,
  condition: 'C',
  folder_uid: (await api(`/api/v1/provisioning/alert-rules/${rule}`)).folderUID,
  group: 'g1',
  labels: { team: 'compat' },
});
let v = await formValues();
check(
  'create_alert_rule',
  !r.isError && v?.name === 'Compat new rule' && v?.queries?.length === 3,
  JSON.stringify({ name: v?.name, q: v?.queries?.length })
);

r = await run('edit_alert_rule', { uid: rule, pending_period: '10m', labels: { severity: 'warning' } });
v = await formValues();
check(
  'edit_alert_rule',
  !r.isError && v?.evaluateFor === '10m' && v?.labels?.some((l) => l.key === 'severity'),
  `${path()} ${r.text} ${JSON.stringify({ for: v?.evaluateFor, uid: v?.uid, labels: v?.labels })}`
);
cur = json((await run('get_current')).text);
check('get_current (rule form)', cur.kind === 'alert_rule' && cur.form?.evaluateFor === '10m', cur.kind);

r = await run('open_contact_point', { name: 'Compat webhook' });
check('open_contact_point', !r.isError && path().includes('/alerting/notifications/receivers/'), r.text);

r = await run('create_contact_point', {
  name: 'Compat email',
  integrations: [{ type: 'email', settings: { addresses: 'ops@example.com' } }],
});
v = await formValues();
check(
  'create_contact_point',
  !r.isError && v?.name === 'Compat email' && v?.items?.[0]?.settings?.addresses === 'ops@example.com',
  JSON.stringify({ name: v?.name, items: v?.items?.length })
);

r = await run('edit_contact_point', {
  name: 'Compat webhook',
  integrations: [{ index: 0, disable_resolve_message: true }],
});
v = await formValues();
check(
  'edit_contact_point',
  !r.isError && v?.items?.[0]?.disableResolveMessage === true && v?.items?.[0]?.settings?.url,
  JSON.stringify(v?.items?.[0] ?? null)
);
cur = json((await run('get_current')).text);
check(
  'get_current (contact point form)',
  cur.kind === 'contact_point' && cur.form?.integrations?.[0]?.type === 'webhook',
  cur.kind
);

// Secrets must be in what the form sends. The save is caught and never reaches Grafana.
const savedSecret = async () => {
  let sent = null;
  const catchSave = (route) => {
    if (route.request().method() === 'GET') {
      return route.fallback();
    }
    sent = route.request().postData();
    return route.fulfill({ status: 500, contentType: 'application/json', body: '{"message":"compat test"}' });
  };
  const receivers = (u) => /receivers|contact-points|alertmanager/.test(u.pathname);
  await page.route(receivers, catchSave);
  await page
    .getByRole('button', { name: /save contact point/i })
    .click({ timeout: 5000 })
    .catch(() => {});
  for (let i = 0; i < 20 && sent === null; i++) {
    await page.waitForTimeout(250);
  }
  await page.unroute(receivers, catchSave);
  return json(sent ?? '').spec?.integrations?.[0];
};
r = await run('edit_contact_point', {
  name: 'Compat secret',
  integrations: [{ index: 0, secure_settings: { password: 'new-secret' } }],
});
cur = json((await run('get_current')).text);
let sent = await savedSecret();
check(
  'edit_contact_point: a new secret is saved, and the other settings stay',
  !r.isError &&
    sent?.settings?.password === 'new-secret' &&
    sent.settings.username === 'compat' &&
    !sent.secureFields?.password,
  `${path()} ${r.text} ${JSON.stringify(sent)}`
);
check(
  'get_current hides a secret that is filled in',
  cur.form?.integrations?.[0]?.secrets_set?.includes('password') && !JSON.stringify(cur).includes('new-secret'),
  JSON.stringify(cur.form)
);
// Grafana's API shows saved secrets as [REDACTED]; sent back, that must not become the password.
await run('open_dashboard', { uid: dash });
r = await run('edit_contact_point', {
  name: 'Compat secret',
  integrations: [{ index: 0, settings: { url: 'http://127.0.0.1:9/new', username: 'compat', password: '[REDACTED]' } }],
});
sent = await savedSecret();
check(
  'edit_contact_point: a saved secret stays when the model sends it back redacted',
  !r.isError &&
    sent?.settings?.url === 'http://127.0.0.1:9/new' &&
    !JSON.stringify(sent).includes('REDACTED') &&
    sent.secureFields?.password === true,
  `${r.text} ${JSON.stringify(sent)}`
);
r = await run('create_contact_point', {
  name: 'Compat telegram',
  integrations: [{ type: 'telegram', settings: { chatid: '1' }, secure_settings: { bottoken: 'new-token' } }],
});
sent = await savedSecret();
check(
  'create_contact_point: the secret is saved',
  !r.isError && sent?.settings?.bottoken === 'new-token' && sent.settings.chatid === '1',
  JSON.stringify(sent ?? r.text)
);

r = await run('create_silence', {
  matchers: [{ name: 'alertname', value: 'Compat rule' }],
  comment: 'compat new',
  duration: '2h',
});
v = await formValues();
check(
  'create_silence',
  !r.isError && v?.comment === 'compat new' && v?.matchers?.[0]?.value === 'Compat rule',
  JSON.stringify({ c: v?.comment })
);

r = await run('edit_silence', { id: silence, comment: 'compat edited' });
v = await formValues();
check('edit_silence', !r.isError && v?.comment === 'compat edited', JSON.stringify({ c: v?.comment }));

r = await run('open_silence', { id: silence });
check('open_silence', !r.isError && path().includes(`/alerting/silence/${silence}/view`), path());

r = await run('open_explore', { datasource_uid: ds, queries: [{ scenarioId: 'random_walk' }], from: 'now-30m' });
await page.waitForTimeout(1500);
cur = json((await run('get_current')).text);
check(
  'open_explore + get_current (explore)',
  !r.isError && path().startsWith('/explore') && cur.kind === 'explore',
  JSON.stringify(cur.panes ?? cur.kind).slice(0, 120)
);

r = await run('open_notification_policies');
check('open_notification_policies', !r.isError && path().startsWith('/alerting/routes'), path());

// Provisioned rules can't be saved from Grafana's editor: refused, no form opened.
if (provisioned) {
  r = await run('edit_alert_rule', { uid: provisioned, pending_period: '5m' });
  check(
    'edit_alert_rule refuses a provisioned rule',
    /provision/i.test(r.text ?? '') && !path().includes(`/${provisioned}/edit`),
    `${path()} ${r.text}`
  );
}

// Answers as the signed-in user (not the LLM app's service account).
r = await run('user_info');
check('user_info is the signed-in user', !r.isError && /"login":\s*"admin"|admin/.test(r.text ?? ''), r.text);
r = await run('list_snapshots');
check('list_snapshots', !r.isError, r.text);

// Search (command palette) has "Open Grafana Assistant"; the home page prompt renders where the slot exists.
await page.goto(`${base}/`);
await page.waitForTimeout(3000);
await page.keyboard.press('Control+k');
await page.waitForTimeout(800);
await page.keyboard.type('Open Grafana Assistant');
await page.waitForTimeout(1200);
const paletteItem = page.getByText('Open Grafana Assistant', { exact: false }).first();
const inPalette = (await paletteItem.count()) > 0;
if (inPalette) {
  await paletteItem.click().catch(() => {});
  await page.waitForTimeout(1500);
}
check('search: Open Grafana Assistant', inPalette, inPalette ? '' : 'not in the command palette');
await page.keyboard.press('Escape').catch(() => {});
await page.goto(`${base}/`);
await page.waitForTimeout(4000);
const homePrompt = await page.locator('textarea').count();
console.log(`(home page prompt ${homePrompt ? 'shown' : 'not shown: this Grafana has no home page assistant slot'})`);

// Nothing was saved.
const after = {
  dashVersion: (await api(`/api/dashboards/uid/${dash}`)).dashboard.version,
  rule: JSON.stringify(await api(`/api/v1/provisioning/alert-rules/${rule}`), ['for', 'labels', 'title']),
  contactPoints: JSON.stringify(
    (await api('/api/v1/provisioning/contact-points')).map((c) => [c.name, c.disableResolveMessage])
  ),
  silence: (await api(`/api/alertmanager/grafana/api/v2/silence/${silence}`)).comment,
  dashboards: (await api('/api/search?type=dash-db')).length,
  rules: (await api('/api/v1/provisioning/alert-rules')).length,
};
check('nothing saved', JSON.stringify(before) === JSON.stringify(after), JSON.stringify(after));
check('no page errors', pageErrors.length === 0, pageErrors.join(' | '));
console.log(`(answered ${discarded} unsaved-changes dialogs with Discard)`);

await browser.close();
const failed = results.filter((x) => !x.ok);
console.log(`Grafana ${version}: ${results.length - failed.length}/${results.length} checks passed`);
for (const x of results) {
  console.log(`  ${x.ok ? 'PASS' : 'FAIL'}  ${x.name}${x.ok ? '' : `  -- ${x.detail}`}`);
}
process.exit(failed.length ? 1 : 0);
