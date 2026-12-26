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

  describe('data source of a panel', () => {
    const queries = (spec: Json) =>
      spec.elements['panel-1'].spec.data.spec.queries.map(({ spec: q }: Json) => [
        q.refId,
        q.query.group,
        q.query.datasource?.name,
      ]);
    const mixed = { type: 'datasource', uid: '-- Mixed --' };
    const set = (value: Json) => ({ op: 'replace' as const, path: '/panels/id=1/datasource', value });
    const addTarget = (value: Json) => ({ op: 'add' as const, path: '/panels/id=1/targets/-', value });
    /** The panel's queries with these (undefined: the default data source). */
    const withQueries = (...names: Array<string | undefined>) => {
      const spec = base();
      const data = spec.elements['panel-1'].spec.data.spec;
      const [first] = data.queries;
      data.queries = names.map((name, i) => {
        const { datasource: _, ...query } = clone(first.spec.query);
        const ds = name ? { group: typeOf(name), datasource: { name } } : { group: '' };
        return { ...first, spec: { ...first.spec, refId: 'ABC'[i], query: { ...query, ...ds } } };
      });
      return spec;
    };

    it('keeps every query where it was when it becomes mixed', () => {
      const { spec, notes } = patch(
        withQueries('prom'),
        set(mixed),
        addTarget({ refId: 'B', datasource: { uid: 'pg' } }),
        addTarget({ refId: 'C' })
      );
      expect(queries(spec)).toEqual([
        ['A', typeOf('prom'), 'prom'],
        ['B', 'postgres', 'pg'],
        ['C', typeOf('prom'), 'prom'],
      ]);
      expect(notes).toEqual([]);
      const fromDefault = patch(
        withQueries(undefined),
        set(mixed),
        addTarget({ refId: 'B', datasource: { uid: 'pg' } })
      );
      expect(queries(fromDefault.spec)).toEqual([
        ['A', '', undefined],
        ['B', 'postgres', 'pg'],
      ]);
      expect(patch(withQueries('prom'), set(mixed))).toMatchObject({
        changed: false,
        notes: [expect.stringContaining('Mixed')],
      });
    });

    it('moves queries that used the default data source', () => {
      const { spec, notes } = patch(withQueries(undefined, undefined), set({ uid: 'pg' }));
      expect(queries(spec)).toEqual([
        ['A', 'postgres', 'pg'],
        ['B', 'postgres', 'pg'],
      ]);
      expect(notes).toEqual([]);
    });

    it('leaves the other queries where they are when the edit moves one of them itself', () => {
      const prom = { type: 'prometheus', uid: 'prom' };
      const { spec } = patch(
        withQueries('prom', 'prom'),
        set({ uid: 'pg' }),
        { op: 'replace', path: '/panels/id=1/targets/0/datasource', value: { uid: 'pg' } },
        { op: 'replace', path: '/panels/id=1/targets/1/datasource', value: prom }
      );
      expect(queries(spec)).toEqual([
        ['A', 'postgres', 'pg'],
        ['B', 'prometheus', 'prom'],
      ]);
    });

    it('can give a query on the default data source the one its neighbour uses', () => {
      const spec = withQueries('prom', undefined);
      const path = '/panels/id=1/targets/1';
      const result = patch(spec, { op: 'add', path: `${path}/datasource`, value: { type: 'prometheus', uid: 'prom' } });
      expect(result.changed).toBe(true);
      expect(queries(result.spec)[1]).toEqual(['B', 'prometheus', 'prom']);
      // Another change of it doesn't move it off the default one.
      const other = patch(spec, { op: 'replace', path: `${path}/expr`, value: 'down' });
      expect(queries(other.spec)[1]).toEqual(['B', '', undefined]);
    });

    it('says so when the change reached no query', () => {
      expect(patch(withQueries(), set({ uid: 'pg' }))).toMatchObject({
        changed: false,
        notes: [expect.stringContaining('has no queries')],
      });
      const spec = withQueries(undefined, 'pg');
      expect(patch(spec, { op: 'replace', path: '/panels/id=1/title', value: 'x' }).notes).toEqual([]);
    });
  });

  it('puts a new panel right below a row into that row, and names the row of every new panel', () => {
    const spec = base();
    spec.layout.spec.rows[1].spec.collapse = false;
    const header = v2ToClassic(spec)
      .panels.filter((p: Json) => p.type === 'row')
      .pop();
    const add = (id: number, y: number) => ({
      op: 'add' as const,
      path: '/panels/-',
      value: { id, type: 'stat', title: 'New', gridPos: { x: 0, y, w: 12, h: 4 } },
    });
    const { spec: out, notes } = patch(spec, add(8, header.gridPos.y), add(9, header.gridPos.y + 1));
    const [first, second] = out.layout.spec.rows.map((r: Json) =>
      r.spec.layout.spec.items.map((i: Json) => i.spec.element.name)
    );
    expect(first).toContain('panel-8');
    expect(second).toContain('panel-9');
    expect(second).not.toContain('panel-8');
    expect(notes).toEqual([
      expect.stringMatching(/New panel 8 "New" is now /),
      'New panel 9 "New" is now in row "Rest".',
    ]);
  });

  describe('rows', () => {
    /** Row A: panels 1 and 2 side by side, then row B with panel 3 (headers 10000 and 10001). */
    const twoRows = (closed = false) => {
      const beside = item('panel-2');
      beside.spec.x = 12;
      const row = (title: string, layout: Json, extra: Json = {}) => ({
        kind: 'RowsLayoutRow',
        spec: { title, collapse: false, conditionalRendering: rule, layout, ...extra },
      });
      return base({
        layout: {
          kind: 'RowsLayout',
          spec: {
            rows: [row('A', grid(item('panel-1'), beside)), row('B', grid(item('panel-3')), { collapse: closed })],
          },
        },
      });
    };
    const rowsOf = (spec: Json) =>
      spec.layout.spec.rows.map((r: Json) => [
        r.spec.title,
        ...r.spec.layout.spec.items.map((i: Json) => `${i.spec.element.name.slice(6)}@${i.spec.x},${i.spec.y}`),
      ]);
    const headers = (spec: Json) => v2ToClassic(spec).panels.filter((p: Json) => p.type === 'row');

    it('keeps a panel moved to the bottom of its row in that row', () => {
      const spec = twoRows();
      const [, b] = headers(spec);
      const moveTo = (id: number, x: number, y: number) =>
        patch(spec, { op: 'replace', path: `/panels/id=${id}/gridPos`, value: { x, y, w: 12, h: 8 } });
      const down = moveTo(2, 0, b.gridPos.y);
      expect(rowsOf(down.spec)).toEqual([
        ['A', '1@0,0', '2@0,8'],
        ['B', '3@0,0'],
      ]);
      expect(down.notes).toEqual([]);
      expect(rowsOf(moveTo(2, 12, b.gridPos.y + 1).spec)[1]).toContain('2@12,0');
    });

    it('puts a new row before the one at the same height, which keeps its panels', () => {
      const spec = twoRows();
      const [, b] = headers(spec);
      const value = { type: 'row', title: 'N', gridPos: { ...b.gridPos } };
      const { spec: out } = patch(spec, { op: 'add', path: '/panels/-', value });
      expect(rowsOf(out)).toEqual([['A', '1@0,0', '2@12,0'], ['N'], ['B', '3@0,0']]);
      expect(out.layout.spec.rows[2]).toEqual(spec.layout.spec.rows[1]);
    });

    it('keeps the place and the hidden settings of a panel or row that is replaced without its id', () => {
      const spec = twoRows();
      const [a] = headers(spec);
      const row = patch(spec, { op: 'replace', path: `/panels/id=${a.id}`, value: { type: 'row', title: 'New name' } });
      const expected = clone(spec);
      expected.layout.spec.rows[0].spec.title = 'New name';
      expect(row).toMatchObject({ spec: expected, notes: [] });
      const { spec: out, notes } = patch(spec, {
        op: 'replace',
        path: '/panels/id=1',
        value: { id: null, type: 'stat', title: 'Load', targets: [] },
      });
      expect(out.layout).toEqual(spec.layout);
      expect(out.elements['panel-1'].spec).toMatchObject({ title: 'Load', vizConfig: { group: 'stat' } });
      expect(notes).toEqual([]);
    });

    it('puts a panel added to a closed row below the ones it has', () => {
      const spec = twoRows(true);
      const [, b] = headers(spec);
      const add = (gridPos?: Json) =>
        patch(spec, { op: 'add', path: `/panels/id=${b.id}/panels/-`, value: { type: 'stat', title: 'New', gridPos } });
      expect(rowsOf(add({ x: 0, y: b.gridPos.y + 9, w: 12, h: 8 }).spec)[1].sort()).toEqual(['3@0,0', '4@0,8', 'B']);
      expect(rowsOf(add().spec)[1].sort()).toEqual(['3@0,0', '4@0,8', 'B']);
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
    expect(notes).toEqual(['New panel 4 "New" is now in row "Rest" (closed, so the panel is hidden).']);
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
