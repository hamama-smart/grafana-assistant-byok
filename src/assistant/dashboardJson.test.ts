import { classicToV2, v2ToClassic } from './dashboardJson';

const typeOf = (uid: string) => (uid === 'pg' ? 'grafana-postgresql-datasource' : undefined);

const classic = {
  title: 'Kit4',
  tags: ['kit4'],
  time: { from: 'now-7d', to: 'now' },
  graphTooltip: 1,
  panels: [
    { id: 1, type: 'row', title: 'Now', collapsed: false, gridPos: { x: 0, y: 0, w: 24, h: 1 } },
    {
      id: 2,
      type: 'stat',
      title: 'pH',
      gridPos: { x: 0, y: 1, w: 6, h: 5 },
      targets: [{ refId: 'A', datasource: { uid: 'pg' }, rawSql: 'select 1', format: 'table' }],
      fieldConfig: { defaults: { unit: 'none' }, overrides: [] },
      options: { reduceOptions: { calcs: ['lastNotNull'] } },
      transformations: [{ id: 'organize', options: {} }],
    },
    { id: 3, type: 'row', title: 'Trends', collapsed: false, gridPos: { x: 0, y: 6, w: 24, h: 1 } },
    {
      id: 4,
      type: 'timeseries',
      title: 'pH over time',
      gridPos: { x: 0, y: 7, w: 24, h: 8 },
      datasource: { type: 'grafana-postgresql-datasource', uid: 'pg' },
      targets: [{ refId: 'A', rawSql: 'select 2' }],
    },
  ],
};

describe('dashboard JSON conversion', () => {
  it('converts classic JSON to a v2 spec like Grafana does', () => {
    const { spec, warnings } = classicToV2(classic, typeOf);
    expect(warnings).toEqual([]);
    expect(spec.cursorSync).toBe('Crosshair');
    expect(spec.timeSettings).toMatchObject({ from: 'now-7d', to: 'now' });
    expect(spec.elements['panel-2'].spec.data.spec.queries[0]).toEqual({
      kind: 'PanelQuery',
      spec: {
        query: {
          kind: 'DataQuery',
          group: 'grafana-postgresql-datasource',
          version: 'v0',
          datasource: { name: 'pg' },
          spec: { rawSql: 'select 1', format: 'table' },
        },
        refId: 'A',
        hidden: false,
      },
    });
    expect(spec.elements['panel-2'].spec.data.spec.transformations).toEqual([
      { kind: 'Transformation', group: 'organize', spec: { options: {} } },
    ]);
    expect(spec.layout.kind).toBe('RowsLayout');
    expect(spec.layout.spec.rows.map((r: { spec: { title: string } }) => r.spec.title)).toEqual(['Now', 'Trends']);
    expect(spec.layout.spec.rows[1].spec.layout.spec.items[0].spec).toMatchObject({ x: 0, y: 0, width: 24, height: 8 });
  });

  it('round-trips through v2 back to classic', () => {
    const { spec } = classicToV2(classic, typeOf);
    const back = v2ToClassic(spec);
    expect(
      back.panels
        .filter((p: { type: string }) => p.type !== 'row')
        .map((p: { id: number; gridPos: unknown }) => [p.id, p.gridPos])
    ).toEqual([
      [2, { x: 0, y: 1, w: 6, h: 5 }],
      [4, { x: 0, y: 7, w: 24, h: 8 }],
    ]);
    expect(classicToV2(back, typeOf).spec.elements).toEqual(spec.elements);
  });

  it('gives panels without ids an id and reports unsupported variables', () => {
    const { spec, warnings } = classicToV2(
      {
        title: 'x',
        panels: [
          { type: 'text', title: 'a' },
          { type: 'text', title: 'b' },
        ],
        templating: { list: [{ name: 'v', type: 'mystery' }] },
      },
      typeOf
    );
    expect(Object.keys(spec.elements)).toEqual(['panel-1', 'panel-2']);
    expect(warnings[0]).toContain('no variable type "mystery"');
  });

  it('round-trips variables through classic templating', () => {
    const vars = {
      title: 'v',
      panels: [],
      templating: {
        list: [
          {
            type: 'custom',
            name: 'probe',
            query: 'do1,do2',
            current: { text: 'do1', value: 'do1' },
            multi: true,
            includeAll: false,
          },
          {
            type: 'query',
            name: 'sensor',
            datasource: { uid: 'pg' },
            query: { rawSql: 'select external_id from sensors' },
            refresh: 1,
            sort: 1,
          },
        ],
      },
    };
    const { spec } = classicToV2(vars, typeOf);
    expect(spec.variables.map((v: { kind: string }) => v.kind)).toEqual(['CustomVariable', 'QueryVariable']);
    const back = v2ToClassic(spec);
    expect(back.templating.list[0]).toMatchObject({ type: 'custom', name: 'probe', query: 'do1,do2', multi: true });
    expect(back.templating.list[1]).toMatchObject({
      type: 'query',
      datasource: { type: 'grafana-postgresql-datasource', uid: 'pg' },
      sort: 1,
    });
    expect(classicToV2(back, typeOf).spec.variables).toEqual(spec.variables);
  });
});

describe('new dashboards', () => {
  const titles = (spec: Record<string, any>) =>
    Object.fromEntries(Object.entries<any>(spec.elements).map(([name, e]) => [name, e.spec.title]));

  it('gives panels in collapsed rows ids of their own', () => {
    const inside = [{ id: 1, title: 'A' }, { id: 2, title: 'B' }, { title: 'C' }, { id: 2, title: 'D' }].map(
      (p, i) => ({ type: 'text', gridPos: { x: 0, y: i, w: 6, h: 1 }, ...p })
    );
    const { spec } = classicToV2({ title: 'x', panels: [{ id: 1, type: 'row', collapsed: true, panels: inside }] });
    expect(titles(spec)).toEqual({ 'panel-1': 'A', 'panel-2': 'B', 'panel-3': 'C', 'panel-4': 'D' });
    const items = spec.layout.spec.rows[0].spec.layout.spec.items;
    expect(new Set(items.map((i: any) => i.spec.element.name)).size).toBe(4);
  });

  it('keeps library panels, repeats, annotations and all variable types', () => {
    const { spec, warnings } = classicToV2({
      title: 'x',
      panels: [
        { id: 1, title: 'Lib', libraryPanel: { uid: 'u', name: 'n' }, gridPos: { x: 0, y: 0, w: 6, h: 4 } },
        { id: 2, type: 'row', title: 'R', repeat: 'host', gridPos: { x: 0, y: 4, w: 24, h: 1 } },
        { id: 3, type: 'stat', repeat: 'host', maxPerRow: 4, gridPos: { x: 0, y: 5, w: 6, h: 4 } },
      ],
      annotations: { list: [{ name: 'Deploys', datasource: { type: 'prometheus', uid: 'p' }, expr: 'd' }] },
      templating: { list: ['adhoc', 'switch', 'groupby'].map((type) => ({ type, name: type })) },
    });
    expect(warnings).toEqual([]);
    expect(spec.elements['panel-1']).toEqual({
      kind: 'LibraryPanel',
      spec: { id: 1, title: 'Lib', libraryPanel: { uid: 'u', name: 'n' } },
    });
    expect(spec.layout.spec.rows[1].spec.repeat).toEqual({ mode: 'variable', value: 'host' });
    expect(spec.layout.spec.rows[1].spec.layout.spec.items[0].spec.repeat).toMatchObject({
      value: 'host',
      maxPerRow: 4,
    });
    expect(spec.annotations.map((a: any) => a.spec.name)).toEqual(['Annotations & Alerts', 'Deploys']);
    expect(spec.variables.map((v: any) => v.kind)).toEqual(['AdhocVariable', 'SwitchVariable', 'GroupByVariable']);
  });

  it('never gives a query the "-- Mixed --" data source', () => {
    const targets = [{ refId: 'A', datasource: { type: 'prometheus', uid: 'p' } }, { refId: 'B' }];
    const { spec } = classicToV2({
      title: 'x',
      panels: [{ type: 'stat', datasource: { type: 'datasource', uid: '-- Mixed --' }, targets }],
    });
    expect(spec.elements['panel-1'].spec.data.spec.queries.map((q: any) => q.spec.query)).toMatchObject([
      { group: 'prometheus', datasource: { name: 'p' } },
      { group: '' },
    ]);
    expect(JSON.stringify(spec)).not.toContain('Mixed');
  });

  it('refuses something that should be a list', () => {
    expect(() => classicToV2({ title: 'x', templating: { list: { '-': {} } } })).toThrow('must be a list');
  });

  it('stacks panels without a position instead of piling them up', () => {
    const { spec } = classicToV2({ title: 'x', panels: [{ type: 'text' }, { type: 'text' }] });
    expect(spec.layout.spec.items.map((i: any) => i.spec.y)).toEqual([0, 8]);
  });

  it('shows text queries of variables as text', () => {
    const list = [{ type: 'query', name: 'v', query: 'select 1', refresh: 0 }];
    const { spec } = classicToV2({ title: 'x', templating: { list } });
    expect(spec.variables[0].spec.query.spec).toEqual({ __legacyStringValue: 'select 1' });
    expect(v2ToClassic(spec).templating.list[0]).toMatchObject({ query: 'select 1', refresh: 0 });
  });
});
