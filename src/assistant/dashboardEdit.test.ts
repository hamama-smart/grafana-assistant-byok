import { applyPatch, PatchOp } from './clientTools';
import { checkDropsParts, editSpec, fillWholeDashboard } from './dashboardEdit';
import { Json, v2ToClassic } from './dashboardJson';

jest.mock('@grafana/runtime', () => ({ config: {} }));

const typeOf = (uid: string) => ({ prom: 'prometheus', pg: 'postgres' })[uid];

const query = (refId: string, spec: Json = { expr: 'up' }, extra: Json = {}) => ({
  kind: 'PanelQuery',
  spec: {
    refId,
    hidden: false,
    query: { kind: 'DataQuery', group: 'prometheus', version: 'v3', datasource: { name: 'prom' }, spec, ...extra },
  },
});
const panel = (id: number, title: string, extra: Json = {}) => ({
  kind: 'Panel',
  spec: {
    id,
    title,
    subtitle: 'kept',
    links: [],
    data: {
      kind: 'QueryGroup',
      spec: {
        queries: [query('A', { expr: 'up' }, { labels: { a: 'b' } })],
        transformations: [
          { kind: 'Transformation', group: 'reduce', spec: { options: {} } },
          { kind: 'Transformation', group: 'organize', spec: { disabled: true, options: { x: 1 } } },
        ],
        queryOptions: { interval: '1m' },
      },
    },
    vizConfig: {
      kind: 'VizConfig',
      group: 'timeseries',
      version: '13.4.0',
      spec: { options: { legend: {} }, fieldConfig: { defaults: { unit: 'short' }, overrides: [] } },
    },
    ...extra,
  },
});
const library = (id: number) => ({
  kind: 'LibraryPanel',
  spec: { id, title: 'Shared', libraryPanel: { uid: 'lib', name: 'Shared panel' } },
});
const item = (name: string, y = 0, extra: Json = {}) => ({
  kind: 'GridLayoutItem',
  spec: { x: 0, y, width: 12, height: 8, element: { kind: 'ElementReference', name }, ...extra },
});
const auto = (name: string, extra: Json = {}) => ({
  kind: 'AutoGridLayoutItem',
  spec: { element: { kind: 'ElementReference', name }, ...extra },
});
const grid = (...items: Json[]) => ({ kind: 'GridLayout', spec: { items } });
const rule = { kind: 'ConditionalRenderingGroup', spec: { visibility: 'show', condition: 'and', items: [] } };

const base = (extra: Json = {}): Json => ({
  title: 'Prod',
  tags: [],
  editable: true,
  cursorSync: 'Off',
  preload: true,
  links: [],
  timeSettings: {
    from: 'now-6h',
    to: 'now',
    timezone: 'utc',
    autoRefresh: '',
    autoRefreshIntervals: ['7s'],
    hideTimepicker: true,
    fiscalYearStartMonth: 3,
    weekStart: 'monday',
    nowDelay: '1m',
  },
  annotations: [
    {
      kind: 'AnnotationQuery',
      spec: { name: 'Annotations & Alerts', builtIn: true, enable: true, hide: true, iconColor: 'blue', query: {} },
    },
    {
      kind: 'AnnotationQuery',
      spec: {
        name: 'Deploys',
        enable: true,
        hide: false,
        iconColor: 'red',
        query: { kind: 'DataQuery', group: 'prometheus', version: 'v0', datasource: { name: 'prom' }, spec: {} },
        legacyOptions: { expr: 'deploys' },
      },
    },
  ],
  variables: [
    {
      kind: 'QueryVariable',
      spec: {
        name: 'host',
        hide: 'inControlsMenu',
        skipUrlSync: true,
        refresh: 'never',
        sort: 'naturalAsc',
        allowCustomValue: false,
        placeholder: 'pick',
        multi: true,
        includeAll: true,
        regex: '',
        current: { text: 'a', value: 'a' },
        options: [],
        query: {
          kind: 'DataQuery',
          group: 'prometheus',
          version: 'v0',
          datasource: { name: 'prom' },
          spec: { __legacyStringValue: 'label_values(host)' },
        },
      },
    },
    {
      kind: 'AdhocVariable',
      group: 'prometheus',
      datasource: { name: 'prom' },
      spec: {
        name: 'filters',
        hide: 'dontHide',
        skipUrlSync: false,
        filters: [{ key: 'a', operator: '=', value: 'b', origin: 'dashboard' }],
        baseFilters: [],
        defaultKeys: [],
        allowCustomValue: true,
        enableGroupBy: true,
      },
    },
    {
      kind: 'SwitchVariable',
      spec: {
        name: 'details',
        hide: 'dontHide',
        skipUrlSync: false,
        current: 'on',
        enabledValue: 'on',
        disabledValue: 'off',
      },
    },
  ],
  elements: { 'panel-1': panel(1, 'CPU'), 'panel-2': library(2), 'panel-3': panel(3, 'Memory') },
  layout: {
    kind: 'RowsLayout',
    spec: {
      rows: [
        {
          kind: 'RowsLayoutRow',
          spec: {
            title: 'Host $host',
            collapse: false,
            repeat: { mode: 'variable', value: 'host' },
            conditionalRendering: rule,
            variables: [{ kind: 'CustomVariable', spec: { name: 'local' } }],
            layout: grid(
              item('panel-1', 0, { repeat: { mode: 'variable', value: 'host', direction: 'h', maxPerRow: 3 } }),
              item('panel-2', 8)
            ),
          },
        },
        {
          kind: 'RowsLayoutRow',
          spec: { title: 'Rest', collapse: true, fillScreen: true, layout: grid(item('panel-3')) },
        },
      ],
    },
  },
  ...extra,
});

const tabs = () =>
  base({
    layout: {
      kind: 'TabsLayout',
      spec: {
        tabs: [
          { kind: 'TabsLayoutTab', spec: { title: 'One', conditionalRendering: rule, layout: grid(item('panel-1')) } },
          {
            kind: 'TabsLayoutTab',
            spec: {
              title: 'Two',
              layout: {
                kind: 'AutoGridLayout',
                spec: { columnWidthMode: 'wide', items: [auto('panel-2'), auto('panel-3')] },
              },
            },
          },
        ],
      },
    },
  });

const patch = (spec: Json, ...ops: PatchOp[]) => editSpec(spec, applyPatch(v2ToClassic(spec), ops), typeOf);
const clone = (v: Json): Json => JSON.parse(JSON.stringify(v));

describe('editing a dashboard', () => {
  it.each([
    ['rows', base],
    ['tabs', tabs],
  ])('changes nothing when the JSON is sent back as it was read (%s)', (_name, make) => {
    const spec = make();
    const result = editSpec(spec, v2ToClassic(spec), typeOf);
    expect(result).toEqual({ spec, changed: false, notes: [], ignored: [] });
  });

  it.each([
    ['rows', base],
    ['tabs', tabs],
  ])('changes only the title of one panel (%s)', (_name, make) => {
    const spec = make();
    const expected = clone(spec);
    expected.elements['panel-1'].spec.title = 'CPU use';
    const result = patch(spec, { op: 'replace', path: '/panels/id=1/title', value: 'CPU use' });
    expect(result).toEqual({ spec: expected, changed: true, notes: [], ignored: [] });
  });

  it('keeps what the classic form does not show when a panel changes', () => {
    const spec = base();
    const { spec: out } = patch(
      spec,
      { op: 'replace', path: '/panels/id=1/targets/0/expr', value: 'down' },
      { op: 'remove', path: '/panels/id=1/transformations/0' },
      { op: 'replace', path: '/panels/id=1/fieldConfig/defaults/unit', value: 'percent' },
      { op: 'remove', path: '/panels/id=1/interval' }
    );
    const p = out.elements['panel-1'].spec;
    expect(p.subtitle).toBe('kept');
    expect(p.data.spec.queries[0].spec.query).toEqual({
      ...spec.elements['panel-1'].spec.data.spec.queries[0].spec.query,
      spec: { expr: 'down' },
    });
    expect(p.data.spec.transformations).toEqual([spec.elements['panel-1'].spec.data.spec.transformations[1]]);
    expect(p.data.spec.queryOptions).toEqual({});
    expect(p.vizConfig.spec.fieldConfig.defaults.unit).toBe('percent');
  });

  it('moves queries along when only the panel data source changes, with the right type', () => {
    const { spec } = patch(base(), { op: 'replace', path: '/panels/id=1/datasource/uid', value: 'pg' });
    expect(spec.elements['panel-1'].spec.data.spec.queries[0].spec.query).toMatchObject({
      group: 'postgres',
      datasource: { name: 'pg' },
    });
  });

  it('forgets the old plugin version when the panel type changes', () => {
    const { spec } = patch(base(), { op: 'replace', path: '/panels/id=1/type', value: 'stat' });
    expect(spec.elements['panel-1'].spec.vizConfig).toMatchObject({ group: 'stat', version: '' });
  });

  it('renames and moves library panels, but refuses to change what they share', () => {
    const { spec } = patch(
      base(),
      { op: 'replace', path: '/panels/id=2/title', value: 'Mine' },
      { op: 'replace', path: '/panels/id=2/gridPos/w', value: 24 }
    );
    expect(spec.elements['panel-2']).toEqual({ ...library(2), spec: { ...library(2).spec, title: 'Mine' } });
    expect(spec.layout.spec.rows[0].spec.layout.spec.items[1].spec.width).toBe(24);
    expect(() => patch(base(), { op: 'add', path: '/panels/id=2/targets', value: [{ refId: 'A' }] })).toThrow(
      'is a library panel'
    );
  });

  it('keeps repeats, show/hide rules and section variables when the layout changes', () => {
    const spec = base();
    const { spec: out, notes } = patch(
      spec,
      { op: 'replace', path: '/panels/id=1/gridPos/h', value: 6 },
      { op: 'add', path: '/panels/-', value: { type: 'stat', title: 'New' } }
    );
    const [first, second] = out.layout.spec.rows;
    const expected = clone(spec.layout.spec.rows[0]);
    expected.spec.layout.spec.items[0].spec.height = 6;
    expect(first).toEqual(expected);
    // Without a position it goes below everything, into the last row.
    expect(second.spec).toMatchObject({ title: 'Rest', collapse: true, fillScreen: true });
    expect(second.spec.layout.spec.items.map((i: Json) => [i.spec.element.name, i.spec.y])).toEqual([
      ['panel-3', 0],
      ['panel-4', 8],
    ]);
    expect(notes).toEqual([]);
  });

  it('changes and removes repeats', () => {
    const { spec } = patch(
      base(),
      { op: 'replace', path: '/panels/id=1/maxPerRow', value: 2 },
      { op: 'remove', path: '/panels/id=10000/repeat' }
    );
    const row = spec.layout.spec.rows[0].spec;
    expect(row.repeat).toBeUndefined();
    expect(row.conditionalRendering).toEqual(rule);
    expect(row.layout.spec.items[0].spec.repeat).toEqual({
      mode: 'variable',
      value: 'host',
      direction: 'h',
      maxPerRow: 2,
    });
  });

  it('keeps the settings of a row without a header', () => {
    const top = { title: '', hideHeader: true, conditionalRendering: rule };
    const spec = base({
      elements: { 'panel-1': panel(1, 'CPU') },
      layout: {
        kind: 'RowsLayout',
        spec: { rows: [{ kind: 'RowsLayoutRow', spec: { ...top, layout: grid(item('panel-1')) } }] },
      },
    });
    const { spec: out } = patch(spec, { op: 'replace', path: '/panels/id=1/gridPos/w', value: 24 });
    expect(out.layout.spec.rows[0].spec).toMatchObject(top);
  });

  it('refuses to move panels by gridPos in a dashboard with tabs, and moves them through `layout`', () => {
    expect(() => patch(tabs(), { op: 'add', path: '/panels/id=1/gridPos', value: { x: 0, y: 0, w: 6, h: 4 } })).toThrow(
      /can't be moved.*"layout"/
    );
    const spec = tabs();
    const { spec: out } = patch(
      spec,
      { op: 'remove', path: '/layout/spec/tabs/1/spec/layout/spec/items/1' },
      { op: 'add', path: '/layout/spec/tabs/0/spec/layout/spec/items/-', value: item('panel-3', 8) }
    );
    expect(out.layout.spec.tabs[0].spec).toMatchObject({ title: 'One', conditionalRendering: rule });
    expect(out.layout.spec.tabs[0].spec.layout.spec.items).toHaveLength(2);
    expect(out.elements).toEqual(spec.elements);
  });

  it('asks for the place of a new panel in a dashboard with tabs, and drops removed ones from it', () => {
    const add: PatchOp = { op: 'add', path: '/panels/-', value: { id: 9, type: 'stat', title: 'New' } };
    expect(() => patch(tabs(), add)).toThrow('Panel 9 "New" has no place in "layout"');
    const { spec } = patch(
      tabs(),
      add,
      { op: 'add', path: '/layout/spec/tabs/1/spec/layout/spec/items/-', value: auto('panel-9') },
      { op: 'remove', path: '/panels/id=2' }
    );
    const items = spec.layout.spec.tabs[1].spec.layout.spec.items;
    expect(items.map((i: Json) => i.spec.element.name)).toEqual(['panel-3', 'panel-9']);
    expect(Object.keys(spec.elements)).toEqual(['panel-1', 'panel-3', 'panel-9']);
  });

  it('keeps element names that are not panel-<id>', () => {
    const spec = tabs();
    spec.elements = { cpu: panel(1, 'CPU'), 'panel-2': library(2), 'panel-3': panel(3, 'Memory') };
    spec.layout.spec.tabs[0].spec.layout.spec.items[0].spec.element.name = 'cpu';
    const { spec: out } = patch(spec, { op: 'replace', path: '/layout/spec/tabs/0/spec/title', value: 'First' });
    expect(out.elements).toEqual(spec.elements);
    expect(out.layout.spec.tabs[0].spec.layout.spec.items[0].spec.element.name).toBe('cpu');
  });

  it('changes one variable without touching the others or the fields it does not show', () => {
    const spec = base();
    const { spec: out } = patch(spec, { op: 'replace', path: '/templating/list/name=host/multi', value: false });
    expect(out.variables[0]).toEqual({ ...spec.variables[0], spec: { ...spec.variables[0].spec, multi: false } });
    expect(out.variables.slice(1)).toEqual(spec.variables.slice(1));
  });

  it('removes variables and annotations only when asked, and says so', () => {
    const { spec, notes } = patch(
      base(),
      { op: 'remove', path: '/templating/list/name=filters' },
      { op: 'remove', path: '/annotations/list/name=Deploys' }
    );
    expect(spec.variables.map((v: Json) => v.spec.name)).toEqual(['host', 'details']);
    expect(spec.annotations.map((a: Json) => a.spec.name)).toEqual(['Annotations & Alerts']);
    expect(notes).toEqual(['Removed variables: filters.', 'Removed annotations: Deploys.']);
  });

  it('adds and changes annotations', () => {
    const spec = base();
    const { spec: out } = patch(
      spec,
      { op: 'replace', path: '/annotations/list/name=Deploys/iconColor', value: 'green' },
      { op: 'add', path: '/annotations/list/-', value: { name: 'Restarts', datasource: { uid: 'prom' }, expr: 'r' } }
    );
    expect(out.annotations[0]).toEqual(spec.annotations[0]);
    expect(out.annotations[1].spec).toEqual({ ...spec.annotations[1].spec, iconColor: 'green' });
    expect(out.annotations[2].spec).toMatchObject({
      name: 'Restarts',
      enable: true,
      query: { group: 'prometheus', datasource: { name: 'prom' } },
      legacyOptions: { expr: 'r' },
    });
  });

  it('adds the first variable and the first transformation where there were none', () => {
    const spec = base({ variables: [], annotations: [] });
    spec.elements['panel-1'].spec.data.spec.transformations = [];
    const { spec: out } = patch(
      spec,
      { op: 'add', path: '/templating/list/-', value: { type: 'constant', name: 'env', query: 'prod' } },
      { op: 'add', path: '/panels/id=1/transformations/-', value: { id: 'reduce', options: {} } }
    );
    expect(out.variables[0].spec).toMatchObject({ name: 'env', query: 'prod', current: { value: 'prod' } });
    expect(out.elements['panel-1'].spec.data.spec.transformations).toEqual([
      { kind: 'Transformation', group: 'reduce', spec: { options: {} } },
    ]);
  });

  it('names the panels a whole-dashboard edit removes, and keeps settings it leaves out', () => {
    const spec = base();
    const before = v2ToClassic(spec);
    const sent = { title: 'Prod', panels: before.panels.filter((p: Json) => p.id !== 3) };
    const { spec: out, notes } = editSpec(spec, fillWholeDashboard(before, sent), typeOf);
    expect(notes).toEqual(['Removed panel: 3 "Memory".']);
    expect(Object.keys(out.elements)).toEqual(['panel-1', 'panel-2']);
    for (const key of ['timeSettings', 'variables', 'annotations', 'preload']) {
      expect(out[key]).toEqual(spec[key]);
    }
  });

  it('gives a new panel its own id when the one it came with is taken', () => {
    const spec = base();
    const { spec: out, notes } = patch(spec, {
      op: 'add',
      path: '/panels/0',
      value: { id: 1, type: 'text', title: 'N' },
    });
    expect(out.elements['panel-1']).toEqual(spec.elements['panel-1']);
    expect(out.elements['panel-4'].spec.title).toBe('N');
    expect(notes.join()).toContain('got id 4');
  });

  it('reports changes Grafana has no place for', () => {
    const { changed, ignored } = patch(base(), { op: 'add', path: '/panels/id=1/thresholds', value: [80] });
    expect(changed).toBe(false);
    expect(ignored).toEqual(['/panels/id=1/thresholds']);
  });

  it("knows when Grafana's own check would drop parts of a spec", () => {
    expect(checkDropsParts(base())).toBe(false);
    expect(checkDropsParts(tabs())).toBe(false);
    expect(checkDropsParts(base({ prompts: [] }))).toBe(true);
    const spec = tabs();
    spec.layout.spec.tabs[0].spec.annotations = [];
    expect(checkDropsParts(spec)).toBe(true);
  });
});
