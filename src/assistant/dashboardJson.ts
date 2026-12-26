// Classic dashboard JSON (what Grafana's API, update_dashboard and most
// examples use, and what models know best) <-> the v2 spec the Dashboard
// Mutation API works with (GET_SPEC / APPLY_SPEC). Lets the assistant build or
// rework a dashboard in one call and leave it unsaved for the user.
//
// The classic form can't hold everything a v2 dashboard has (tabs, auto grids,
// show/hide rules, ...). So an existing dashboard is never rebuilt from it:
// dashboardEdit.ts applies only what an edit changed to Grafana's own spec.
//
// Layouts the classic form has no place for are shown as Grafana's v2 `layout`
// object, with the panels named "panel-<id>".

export type Json = Record<string, any>;

export interface ConvertResult {
  spec: Json;
  warnings: string[];
}

const DEFAULT_REFRESH_INTERVALS = ['5s', '10s', '30s', '1m', '5m', '15m', '30m', '1h', '2h', '1d'];
const CURSOR_SYNC = ['Off', 'Crosshair', 'Tooltip'];

const BUILT_IN_ANNOTATION = {
  kind: 'AnnotationQuery',
  spec: {
    query: { kind: 'DataQuery', group: 'grafana', version: 'v0', datasource: { name: '-- Grafana --' }, spec: {} },
    enable: true,
    hide: true,
    iconColor: 'rgba(0, 211, 255, 1)',
    name: 'Annotations & Alerts',
    builtIn: true,
    legacyOptions: { type: 'dashboard' },
  },
};

/** Looks up a data source type by UID (for queries that only name the UID). */
export type DatasourceTypeOf = (uid: string) => string | undefined;

/** The data source type of a reference: what a v2 query calls its group. */
export type TypeResolver = (ref: { uid?: string; type?: string }) => string;

/** Grafana keeps queries that are plain text (old style) under this key. */
const TEXT_QUERY = '__legacyStringValue';

function dsRef(ref: any): { uid?: string; type?: string } {
  if (!ref) {
    return {};
  }
  if (typeof ref === 'string') {
    return { uid: ref };
  }
  return { uid: ref.uid, type: ref.type };
}

/** A classic data source reference as the fields of a v2 query (or ad hoc variable). */
function dsFields(ref: any, resolve: TypeResolver): Json {
  const ds = dsRef(ref);
  return { group: resolve(ds), ...(ds.uid ? { datasource: { name: ds.uid } } : {}) };
}

/** The classic reference of a v2 query's data source (undefined when it names none). */
function classicDs(q: Json): Json | undefined {
  return q.group || q.datasource?.name
    ? { ...(q.group ? { type: q.group } : {}), ...(q.datasource?.name ? { uid: q.datasource.name } : {}) }
    : undefined;
}

/** A list in classic JSON; anything else there is a mistake worth reporting, not an empty list. */
export function list(value: unknown, where: string): Json[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(`"${where}" must be a list`);
  }
  return value;
}

/** "-- Mixed --" on a panel only means that its queries name their own data sources; no query can use it. */
export const isMixed = (ref: any) => dsRef(ref).uid === '-- Mixed --';

export function panelQuery(target: Json, panelDs: any, resolve: TypeResolver): Json {
  const { refId, datasource, hide, ...rest } = target;
  const ds = [datasource, panelDs].find((ref) => ref && !isMixed(ref));
  return {
    kind: 'PanelQuery',
    spec: {
      query: { kind: 'DataQuery', version: 'v0', ...dsFields(ds, resolve), spec: rest },
      refId: refId ?? 'A',
      hidden: Boolean(hide),
    },
  };
}

export function transformation(t: Json): Json {
  const { id, ...spec } = t;
  return { kind: 'Transformation', group: id, spec };
}

const QUERY_OPTIONS = [
  'maxDataPoints',
  'interval',
  'timeFrom',
  'timeTo',
  'timeShift',
  'timeCompare',
  'hideTimeOverride',
  'cacheTimeout',
  'queryCachingTTL',
];

/** The v2 element of a classic panel. Library panels only point to the library: their content lives there. */
export function panelElement(p: Json, resolve: TypeResolver): Json {
  const where = `panel ${p.id}`;
  if (p.libraryPanel) {
    return {
      kind: 'LibraryPanel',
      spec: {
        id: Number(p.id),
        title: p.title ?? '',
        libraryPanel: { uid: p.libraryPanel.uid, name: p.libraryPanel.name ?? p.title ?? '' },
      },
    };
  }
  const queryOptions: Json = {};
  for (const key of QUERY_OPTIONS) {
    if (p[key] !== undefined && p[key] !== null) {
      queryOptions[key] = p[key];
    }
  }
  return {
    kind: 'Panel',
    spec: {
      id: Number(p.id),
      title: p.title ?? '',
      ...(p.description ? { description: p.description } : {}),
      ...(p.subtitle ? { subtitle: p.subtitle } : {}),
      ...(p.transparent ? { transparent: true } : {}),
      links: list(p.links, `${where}: links`).map((l) => ({ ...l, title: l.title ?? '', url: l.url ?? '' })),
      data: {
        kind: 'QueryGroup',
        spec: {
          queries: list(p.targets, `${where}: targets`).map((t) => panelQuery(t, p.datasource, resolve)),
          transformations: list(p.transformations, `${where}: transformations`).map(transformation),
          queryOptions,
        },
      },
      vizConfig: {
        kind: 'VizConfig',
        group: p.type ?? 'timeseries',
        version: p.pluginVersion ?? '',
        spec: {
          options: p.options ?? {},
          fieldConfig: {
            defaults: p.fieldConfig?.defaults ?? {},
            overrides: list(p.fieldConfig?.overrides, `${where}: fieldConfig.overrides`),
          },
        },
      },
    },
  };
}

export interface GridPos {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function gridItem(p: Json, name: string, pos: GridPos): Json {
  return {
    kind: 'GridLayoutItem',
    spec: {
      x: pos.x,
      y: pos.y,
      width: pos.w,
      height: pos.h,
      element: { kind: 'ElementReference', name },
      ...(p.repeat
        ? {
            repeat: {
              mode: 'variable',
              value: p.repeat,
              ...(p.repeatDirection ? { direction: p.repeatDirection } : {}),
              ...(p.maxPerRow ? { maxPerRow: p.maxPerRow } : {}),
            },
          }
        : {}),
    },
  };
}

/** What a classic row says about a v2 row (its panels aside). */
export function rowSpec(r: Json): Json {
  return {
    title: r.title ?? '',
    collapse: Boolean(r.collapsed),
    ...(r.repeat ? { repeat: { mode: 'variable', value: r.repeat } } : {}),
  };
}

const HIDE = ['dontHide', 'hideLabel', 'hideVariable', 'inControlsMenu'];
const REFRESH = ['never', 'onDashboardLoad', 'onTimeRangeChanged'];
const SORT = [
  'disabled',
  'alphabeticalAsc',
  'alphabeticalDesc',
  'numericalAsc',
  'numericalDesc',
  'alphabeticalCaseInsensitiveAsc',
  'alphabeticalCaseInsensitiveDesc',
  'naturalAsc',
  'naturalDesc',
];
const TYPES: Record<string, string> = {
  QueryVariable: 'query',
  CustomVariable: 'custom',
  ConstantVariable: 'constant',
  TextVariable: 'textbox',
  DatasourceVariable: 'datasource',
  IntervalVariable: 'interval',
  AdhocVariable: 'adhoc',
  GroupByVariable: 'groupby',
  SwitchVariable: 'switch',
};

const text = (v: unknown): string | string[] => (Array.isArray(v) ? v.map(String) : String(v ?? ''));

/** A variable's selected value; `fallback` is used when the JSON doesn't say. */
function currentOf(v: Json, fallback = ''): Json {
  const value = v.current?.value ?? fallback;
  return { text: text(v.current?.text ?? value), value: text(value) };
}

const optional = (v: Json, keys: string[]): Json =>
  Object.fromEntries(keys.filter((k) => v[k] !== undefined && v[k] !== null && v[k] !== '').map((k) => [k, v[k]]));

/** A classic variable as a v2 one, or null for a type Grafana's v2 dashboards don't have. */
export function variable(v: Json, resolve: TypeResolver): Json | null {
  const base = {
    name: v.name,
    ...optional(v, ['label', 'description']),
    hide: HIDE[v.hide ?? 0] ?? 'dontHide',
    skipUrlSync: Boolean(v.skipUrlSync),
  };
  const choices = {
    options: list(v.options, `variable ${v.name}: options`),
    multi: Boolean(v.multi),
    includeAll: Boolean(v.includeAll),
    allowCustomValue: v.allowCustomValue ?? true,
    ...optional(v, ['allValue']),
  };
  switch (v.type) {
    case 'custom':
      return {
        kind: 'CustomVariable',
        spec: {
          ...base,
          ...choices,
          query: v.query ?? '',
          current: currentOf(v),
          ...optional(v, ['valuesFormat']),
        },
      };
    case 'constant':
      return {
        kind: 'ConstantVariable',
        spec: { ...base, hide: 'hideVariable', query: v.query ?? '', current: currentOf(v, v.query) },
      };
    case 'textbox':
      return { kind: 'TextVariable', spec: { ...base, query: v.query ?? '', current: currentOf(v, v.query) } };
    case 'interval':
      return {
        kind: 'IntervalVariable',
        spec: {
          ...base,
          query: v.query ?? '1m,10m,1h,1d',
          current: currentOf(v),
          options: choices.options,
          auto: Boolean(v.auto),
          auto_min: v.auto_min ?? '10s',
          auto_count: v.auto_count ?? 30,
          refresh: 'onTimeRangeChanged',
        },
      };
    case 'datasource':
      return {
        kind: 'DatasourceVariable',
        spec: {
          ...base,
          ...choices,
          pluginId: v.query ?? '',
          refresh: 'onDashboardLoad',
          regex: v.regex ?? '',
          current: currentOf(v),
        },
      };
    case 'query': {
      const q = typeof v.query === 'string' ? (v.query ? { [TEXT_QUERY]: v.query } : {}) : (v.query ?? {});
      return {
        kind: 'QueryVariable',
        spec: {
          ...base,
          ...choices,
          current: currentOf(v),
          query: { kind: 'DataQuery', version: 'v0', ...dsFields(v.datasource, resolve), spec: q },
          refresh: REFRESH[v.refresh ?? 1] ?? 'onDashboardLoad',
          regex: v.regex ?? '',
          sort: SORT[v.sort ?? 0] ?? 'disabled',
          ...optional(v, ['definition', 'regexApplyTo', 'staticOptions', 'staticOptionsOrder']),
        },
      };
    }
    case 'adhoc':
      return {
        kind: 'AdhocVariable',
        ...dsFields(v.datasource, resolve),
        spec: {
          ...base,
          baseFilters: list(v.baseFilters, `variable ${v.name}: baseFilters`),
          filters: list(v.filters, `variable ${v.name}: filters`),
          defaultKeys: list(v.defaultKeys, `variable ${v.name}: defaultKeys`).map((k) =>
            typeof k === 'string' ? { text: k, value: k } : k
          ),
          allowCustomValue: v.allowCustomValue ?? true,
          ...(v.enableGroupBy ? { enableGroupBy: true } : {}),
        },
      };
    case 'groupby':
      return {
        kind: 'GroupByVariable',
        ...dsFields(v.datasource, resolve),
        spec: { ...base, options: choices.options, multi: v.multi ?? true, current: currentOf(v) },
      };
    case 'switch': {
      // Classic JSON keeps the two values as options: on first, then off.
      const [on = 'true', off = 'false'] = choices.options.map((o) => String(o.value));
      return {
        kind: 'SwitchVariable',
        spec: { ...base, enabledValue: on, disabledValue: off, current: String(v.current?.value ?? off) },
      };
    }
    default:
      return null;
  }
}

/** A classic annotation query as a v2 one. Fields v2 has no place for stay in legacyOptions, as in Grafana. */
export function annotation(a: Json, resolve: TypeResolver): Json {
  const { name, enable, hide, iconColor, builtIn, datasource, target, filter, mappings, placement, ...rest } = a;
  const { group, ...ds } = dsFields(datasource, resolve);
  return {
    kind: 'AnnotationQuery',
    spec: {
      name: name ?? '',
      enable: enable ?? true,
      hide: Boolean(hide),
      iconColor: iconColor ?? 'red',
      builtIn: Boolean(builtIn),
      query: {
        kind: 'DataQuery',
        version: 'v0',
        group: group || (builtIn ? 'grafana' : ''),
        ...ds,
        spec: target ?? {},
      },
      ...(filter?.ids?.length ? { filter } : {}),
      ...(mappings ? { mappings } : {}),
      ...(placement ? { placement } : {}),
      ...(Object.keys(rest).length ? { legacyOptions: rest } : {}),
    },
  };
}

export function dashboardLink(l: Json): Json {
  return {
    title: l.title ?? '',
    type: l.type ?? 'link',
    icon: l.icon ?? 'external link',
    tooltip: l.tooltip ?? '',
    url: l.url ?? '',
    tags: l.tags ?? [],
    asDropdown: Boolean(l.asDropdown),
    targetBlank: Boolean(l.targetBlank),
    includeVars: Boolean(l.includeVars),
    keepTime: Boolean(l.keepTime),
    ...(l.placement ? { placement: l.placement } : {}),
  };
}

/** The dashboard's own settings (not its panels, layout, variables, annotations or links). */
export function dashboardSettings(dash: Json): Json {
  const time = dash.time ?? {};
  const picker = dash.timepicker ?? {};
  return {
    title: dash.title ?? 'New dashboard',
    description: dash.description ?? '',
    tags: list(dash.tags, 'tags'),
    editable: dash.editable ?? true,
    cursorSync: CURSOR_SYNC[dash.graphTooltip ?? 0] ?? 'Off',
    liveNow: Boolean(dash.liveNow),
    preload: Boolean(dash.preload),
    timeSettings: {
      timezone: dash.timezone || 'browser',
      from: time.from ?? 'now-6h',
      to: time.to ?? 'now',
      autoRefresh: dash.refresh || '',
      autoRefreshIntervals: picker.refresh_intervals ?? DEFAULT_REFRESH_INTERVALS,
      hideTimepicker: Boolean(picker.hidden),
      fiscalYearStartMonth: dash.fiscalYearStartMonth ?? 0,
      ...(dash.weekStart ? { weekStart: dash.weekStart } : {}),
      ...(picker.nowDelay ? { nowDelay: picker.nowDelay } : {}),
      ...(picker.quick_ranges ? { quickRanges: picker.quick_ranges } : {}),
    },
  };
}

// --- panels and rows ---------------------------------------------------------

export const isRow = (p: Json) => p.type === 'row';

/** All panels of a classic dashboard except the rows themselves, including those inside collapsed rows. */
export function flatPanels(dash: Json): Json[] {
  return list(dash.panels, 'panels').flatMap((p) => (isRow(p) ? list(p.panels, 'panels of a row') : [p]));
}

/**
 * Gives every panel an id of its own. An id used twice stays with the first
 * panel, or with the one `isOwner` recognises; ids in `taken` are never reused.
 */
export function assignIds(panels: Json[], taken: Iterable<number> = [], isOwner: (p: Json) => boolean = () => false) {
  const owners = new Map<number, Json>();
  for (const p of panels) {
    const id = typeof p.id === 'string' && p.id.trim() ? Number(p.id) : p.id;
    if (Number.isSafeInteger(id) && id >= 0) {
      p.id = id;
      if (!owners.has(id) || (isOwner(p) && !isOwner(owners.get(id)!))) {
        owners.set(id, p);
      }
    }
  }
  let next = Math.max(0, ...taken, ...owners.keys()) + 1;
  for (const p of panels) {
    if (owners.get(p.id) !== p) {
      p.id = next++;
    }
  }
}

/** Panels that belong together in the classic grid: those above the first row (row null), then each row's. */
export interface PanelGroup {
  row: Json | null;
  items: Array<{ panel: Json; pos: GridPos }>;
}

const bottomOf = (panels: Json[]) =>
  Math.max(0, ...panels.map((p) => (p.gridPos?.y ?? 0) + (p.gridPos?.h ?? (isRow(p) ? 1 : 8))));

/** Puts panels without a position below the others, in their order. */
function placeMissing(panels: Json[], top = 0) {
  let y = Math.max(top, bottomOf(panels.filter((p) => typeof p.gridPos?.y === 'number')));
  for (const p of panels) {
    if (typeof p.gridPos?.y !== 'number') {
      p.gridPos = { x: 0, w: isRow(p) ? 24 : 12, h: isRow(p) ? 1 : 8, ...p.gridPos, y };
      y += p.gridPos.h;
    }
  }
}

/**
 * Sorts classic panels into rows, with positions relative to the row (as v2
 * layouts have them). A row header is as wide as the dashboard, so a panel
 * can't really be at its height: `isAbove` says which ones there were meant for
 * the end of the row above. Of two rows at one height the one `isNew` recognises
 * comes first, so the other keeps its panels.
 */
export function groupPanels(
  dash: Json,
  isAbove: (p: Json) => boolean = () => false,
  isNew: (row: Json) => boolean = () => false
): PanelGroup[] {
  const panels = [...list(dash.panels, 'panels')];
  placeMissing(panels);
  const order = (p: Json) => (isRow(p) ? (isNew(p) ? 1 : 2) : isAbove(p) ? 0 : 3);
  panels.sort(
    (a, b) =>
      a.gridPos.y - b.gridPos.y ||
      (panels.some((r) => isRow(r) && r.gridPos.y === a.gridPos.y) ? order(a) - order(b) : 0) ||
      (a.gridPos.x ?? 0) - (b.gridPos.x ?? 0)
  );
  const groups: PanelGroup[] = [];
  const add = (group: PanelGroup, panel: Json, top: number) => {
    const g = panel.gridPos;
    group.items.push({ panel, pos: { x: g.x ?? 0, y: Math.max(0, g.y - top), w: g.w ?? 12, h: g.h ?? 8 } });
  };
  for (const [n, p] of panels.entries()) {
    if (isRow(p)) {
      const group: PanelGroup = { row: p, items: [] };
      groups.push(group);
      // Collapsed rows keep their panels inside, at the height they had when the row was closed.
      const inside = list(p.panels, 'panels of a row');
      // Added to a closed row whose own panels are listed below its header: placed like those.
      const nextRow = panels.findIndex((r, i) => i > n && isRow(r));
      const below = panels.slice(n + 1, nextRow === -1 ? undefined : nextRow);
      placeMissing(inside, Math.max(p.gridPos.y + 1, bottomOf(below)));
      const top = below.length ? p.gridPos.y + 1 : Math.min(...inside.map((c) => c.gridPos.y));
      inside.forEach((c) => add(group, c, top));
      continue;
    }
    if (!groups.length) {
      groups.push({ row: null, items: [] });
    }
    const group = groups[groups.length - 1];
    add(group, p, group.row ? group.row.gridPos.y + 1 : 0);
  }
  return groups;
}

/** The element names a v2 layout shows, in order, at any depth. */
export function layoutNames(layout: any): string[] {
  const s = layout?.spec ?? {};
  return [
    ...(s.items ?? []).flatMap((i: Json) => (i.spec?.element?.name ? [i.spec.element.name] : [])),
    ...[...(s.rows ?? []), ...(s.tabs ?? [])].flatMap((c: Json) => layoutNames(c.spec?.layout)),
  ];
}

/** A copy of a v2 layout with its panels renamed; panels `rename` returns null for are taken out. */
export function mapLayout(layout: Json, rename: (name: string) => string | null): Json {
  const s = layout.spec ?? {};
  const sections = (all: Json[]) =>
    all.map((c) => (c.spec?.layout ? { ...c, spec: { ...c.spec, layout: mapLayout(c.spec.layout, rename) } } : c));
  return {
    ...layout,
    spec: {
      ...s,
      ...(Array.isArray(s.items)
        ? {
            items: s.items.flatMap((i: Json) => {
              const name = rename(i.spec?.element?.name);
              return name === null ? [] : [{ ...i, spec: { ...i.spec, element: { kind: 'ElementReference', name } } }];
            }),
          }
        : {}),
      ...(Array.isArray(s.rows) ? { rows: sections(s.rows) } : {}),
      ...(Array.isArray(s.tabs) ? { tabs: sections(s.tabs) } : {}),
    },
  };
}

/** Throws unless `layout` shows each of these panels exactly once (names are "panel-<id>"). */
export function checkLayout(layout: Json, panels: Json[]) {
  const names = layoutNames(layout);
  const ids = new Set(panels.map((p) => `panel-${p.id}`));
  const unknown = names.find((n) => !ids.has(n));
  if (unknown) {
    throw new Error(`"layout" shows "${unknown}", but there is no panel with that id`);
  }
  const twice = names.find((n, i) => names.indexOf(n) !== i);
  if (twice) {
    throw new Error(`"layout" shows "${twice}" more than once`);
  }
  const missing = panels.find((p) => !names.includes(`panel-${p.id}`));
  if (missing) {
    throw new Error(
      `Panel ${missing.id} "${missing.title ?? ''}" has no place in "layout". This dashboard's panels are placed by "layout" (tabs, rows or an auto grid), not by gridPos: add an item with element {kind: "ElementReference", name: "panel-${missing.id}"} to the "items" list where it should go`
    );
  }
}

/** Classic dashboard JSON -> v2 spec for APPLY_SPEC. For new dashboards; edits go through dashboardEdit.ts. */
export function classicToV2(source: Json, typeOf: DatasourceTypeOf = () => undefined): ConvertResult {
  const dash: Json = JSON.parse(JSON.stringify(source));
  const resolve: TypeResolver = (ds) => ds.type ?? (ds.uid ? typeOf(ds.uid) : undefined) ?? '';
  const warnings: string[] = [];
  const panels = flatPanels(dash);
  assignIds(panels);
  const elements: Json = Object.fromEntries(panels.map((p) => [`panel-${p.id}`, panelElement(p, resolve)]));
  let layout: Json;
  if (dash.layout) {
    checkLayout(dash.layout, panels);
    layout = dash.layout;
  } else {
    const grid = (g?: PanelGroup) => ({
      kind: 'GridLayout',
      spec: { items: (g?.items ?? []).map(({ panel, pos }) => gridItem(panel, `panel-${panel.id}`, pos)) },
    });
    const groups = groupPanels(dash);
    layout = groups.some((g) => g.row)
      ? {
          kind: 'RowsLayout',
          spec: {
            rows: groups.map((g) => ({
              kind: 'RowsLayoutRow',
              spec: {
                ...(g.row ? rowSpec(g.row) : { title: '', collapse: false, hideHeader: true }),
                layout: grid(g),
              },
            })),
          },
        }
      : grid(groups[0]);
  }
  const annotations = list(dash.annotations?.list, 'annotations.list').map((a) => annotation(a, resolve));
  if (!annotations.some((a) => a.spec.builtIn)) {
    annotations.unshift(BUILT_IN_ANNOTATION);
  }
  const variables = list(dash.templating?.list, 'templating.list').flatMap((v) => {
    const converted = variable(v, resolve);
    if (!converted) {
      warnings.push(unsupportedVariable(v));
    }
    return converted ?? [];
  });
  return {
    spec: {
      ...dashboardSettings(dash),
      links: list(dash.links, 'links').map(dashboardLink),
      annotations,
      variables,
      elements,
      layout,
    },
    warnings,
  };
}

export const unsupportedVariable = (v: Json) =>
  `Variable "${v.name}" was left out: Grafana has no variable type "${v.type}". Use one of ${Object.values(TYPES).join(', ')}.`;

// --- v2 -> classic -----------------------------------------------------------

function targetOf(q: Json): Json {
  const s = q.spec ?? {};
  const dq = s.query ?? {};
  const datasource = classicDs(dq);
  return {
    refId: s.refId ?? 'A',
    ...(s.hidden ? { hide: true } : {}),
    ...(datasource ? { datasource } : {}),
    ...(dq.spec ?? {}),
  };
}

/** GET_SPEC names the transformation in `group`; the older v2beta1 form names it in `kind`. */
const classicTransformation = (t: Json): Json => ({ ...t.spec, id: t.group ?? t.kind });

function classicPanel(id: number, el: Json, place: Json): Json {
  const s = el?.spec ?? {};
  if (el?.kind !== 'Panel') {
    // A library panel (its content is in the library), or a kind we don't know: shown, not editable.
    return {
      id,
      title: s.title ?? '',
      ...(s.libraryPanel ? { libraryPanel: s.libraryPanel } : { type: el?.kind }),
      ...place,
    };
  }
  const data = s.data?.spec ?? {};
  const targets = (data.queries ?? []).map(targetOf);
  return {
    id,
    type: s.vizConfig?.group ?? 'timeseries',
    ...(s.vizConfig?.version ? { pluginVersion: s.vizConfig.version } : {}),
    title: s.title ?? '',
    ...(s.description ? { description: s.description } : {}),
    ...(s.subtitle ? { subtitle: s.subtitle } : {}),
    ...place,
    ...(targets[0]?.datasource ? { datasource: targets[0].datasource } : {}),
    targets,
    ...(data.transformations?.length ? { transformations: data.transformations.map(classicTransformation) } : {}),
    fieldConfig: s.vizConfig?.spec?.fieldConfig ?? { defaults: {}, overrides: [] },
    options: s.vizConfig?.spec?.options ?? {},
    ...(s.links?.length ? { links: s.links } : {}),
    ...(s.transparent ? { transparent: true } : {}),
    ...data.queryOptions,
  };
}

/** Whether classic JSON can show this layout: one grid, or rows of grids (only the first without a header). */
export function isClassicLayout(layout: any): boolean {
  if (!layout?.kind || layout.kind === 'GridLayout') {
    return true;
  }
  return (
    layout.kind === 'RowsLayout' &&
    (layout.spec?.rows ?? []).every(
      (r: Json, i: number) => r.spec?.layout?.kind === 'GridLayout' && (i === 0 || !r.spec.hideHeader)
    )
  );
}

export interface ClassicView {
  dash: Json;
  /** Classic panel id -> element name in the spec. */
  names: Map<number, string>;
  /** Classic row id -> the row's place in the spec's rows. */
  rows: Map<number, number>;
}

/** A v2 spec as classic JSON, and which panel and row in it is which in the spec. */
export function classicView(spec: Json): ClassicView {
  const elements: Json = spec.elements ?? {};
  const layout = spec.layout ?? {};
  // Every element gets a classic id: its own where possible (two elements may claim the same one).
  const byName = new Map<string, { id: number }>();
  for (const name of new Set([...layoutNames(layout), ...Object.keys(elements)])) {
    if (elements[name]) {
      byName.set(name, { id: elements[name].spec?.id ?? Number(name.replace(/^panel-/, '')) });
    }
  }
  assignIds([...byName.values()]);
  const names = new Map([...byName].map(([name, { id }]) => [id, name]));
  const rows = new Map<number, number>();
  const panels: Json[] = [];
  const shown = new Set<string>();
  const show = (name: string, place: Json) => {
    const known = byName.get(name);
    if (known && !shown.has(name)) {
      shown.add(name);
      panels.push(classicPanel(known.id, elements[name], place));
    }
  };
  /** Adds a grid's panels below `top`; returns where they end. */
  const showGrid = (grid: Json, top: number) => {
    let end = top;
    for (const { spec: s } of grid?.spec?.items ?? []) {
      const gridPos = { x: s.x ?? 0, y: top + (s.y ?? 0), w: s.width ?? 12, h: s.height ?? 8 };
      show(s.element?.name, {
        gridPos,
        ...(s.repeat
          ? {
              repeat: s.repeat.value,
              ...(s.repeat.direction ? { repeatDirection: s.repeat.direction } : {}),
              ...(s.repeat.maxPerRow ? { maxPerRow: s.repeat.maxPerRow } : {}),
            }
          : {}),
      });
      end = Math.max(end, gridPos.y + gridPos.h);
    }
    return end;
  };
  const classic = isClassicLayout(layout);
  if (classic && layout.kind === 'RowsLayout') {
    let y = 0;
    let rowId = Math.max(9999, ...names.keys()) + 1;
    (layout.spec?.rows ?? []).forEach(({ spec: r }: Json, i: number) => {
      if (!r.hideHeader) {
        rows.set(rowId, i);
        panels.push({
          id: rowId++,
          type: 'row',
          title: r.title ?? '',
          collapsed: Boolean(r.collapse),
          gridPos: { x: 0, y: y++, w: 24, h: 1 },
          ...(r.repeat ? { repeat: r.repeat.value } : {}),
          panels: [],
        });
      }
      y = showGrid(r.layout, y);
    });
  } else if (classic) {
    showGrid(layout, 0);
  }
  // Panels of other layouts have no classic position; `layout` below says where they are.
  for (const name of byName.keys()) {
    show(name, {});
  }
  const ts = spec.timeSettings ?? {};
  const intervals = ts.autoRefreshIntervals;
  const timepicker = {
    ...(ts.hideTimepicker ? { hidden: true } : {}),
    ...(intervals && String(intervals) !== String(DEFAULT_REFRESH_INTERVALS) ? { refresh_intervals: intervals } : {}),
    ...(ts.nowDelay ? { nowDelay: ts.nowDelay } : {}),
    ...(ts.quickRanges ? { quick_ranges: ts.quickRanges } : {}),
  };
  const dash = {
    title: spec.title ?? '',
    description: spec.description ?? '',
    tags: spec.tags ?? [],
    editable: spec.editable ?? true,
    graphTooltip: Math.max(0, CURSOR_SYNC.indexOf(spec.cursorSync ?? 'Off')),
    ...(spec.liveNow ? { liveNow: true } : {}),
    ...(spec.preload ? { preload: true } : {}),
    time: { from: ts.from ?? 'now-6h', to: ts.to ?? 'now' },
    timezone: ts.timezone ?? 'browser',
    refresh: ts.autoRefresh ?? '',
    ...(Object.keys(timepicker).length ? { timepicker } : {}),
    ...(ts.weekStart ? { weekStart: ts.weekStart } : {}),
    ...(ts.fiscalYearStartMonth ? { fiscalYearStartMonth: ts.fiscalYearStartMonth } : {}),
    links: spec.links ?? [],
    panels,
    ...(classic
      ? {}
      : { layout: mapLayout(layout, (name) => (byName.has(name) ? `panel-${byName.get(name)!.id}` : name)) }),
    ...(spec.variables?.length ? { templating: { list: spec.variables.map(classicVariable) } } : {}),
    ...(spec.annotations?.length ? { annotations: { list: spec.annotations.map(classicAnnotation) } } : {}),
  };
  // A copy, so changing the JSON never changes Grafana's spec.
  return { dash: JSON.parse(JSON.stringify(dash)), names, rows };
}

/** v2 spec (GET_SPEC) -> classic dashboard JSON, for the model to read and edit. */
export function v2ToClassic(spec: Json): Json {
  return classicView(spec).dash;
}

/** A v2 annotation query as classic JSON (the inverse of annotation()). */
function classicAnnotation(a: Json): Json {
  const s = a.spec ?? {};
  const datasource = classicDs(s.query ?? {});
  return {
    ...s.legacyOptions,
    name: s.name ?? '',
    enable: s.enable ?? true,
    hide: Boolean(s.hide),
    iconColor: s.iconColor ?? 'red',
    ...(s.builtIn ? { builtIn: 1 } : {}),
    ...(datasource ? { datasource } : {}),
    ...(Object.keys(s.query?.spec ?? {}).length ? { target: s.query.spec } : {}),
    ...(s.filter ? { filter: s.filter } : {}),
    ...(s.mappings ? { mappings: s.mappings } : {}),
    ...(s.placement ? { placement: s.placement } : {}),
  };
}

/** A v2 variable as classic templating JSON (the inverse of variable()). */
function classicVariable(v: Json): Json {
  const s = v.spec ?? {};
  const out: Json = {
    type: TYPES[v.kind] ?? v.kind,
    name: s.name,
    ...optional(s, ['label', 'description']),
    hide: Math.max(0, HIDE.indexOf(s.hide)),
    ...(s.skipUrlSync ? { skipUrlSync: true } : {}),
    ...(s.current ? { current: s.current } : {}),
    ...(s.options ? { options: s.options } : {}),
    ...(s.multi !== undefined ? { multi: s.multi } : {}),
    ...(s.includeAll !== undefined ? { includeAll: s.includeAll } : {}),
    ...(s.allowCustomValue === false ? { allowCustomValue: false } : {}),
    ...optional(s, ['allValue', 'definition', 'regexApplyTo', 'staticOptions', 'staticOptionsOrder', 'valuesFormat']),
  };
  switch (v.kind) {
    case 'QueryVariable': {
      const q = s.query ?? {};
      out.datasource = classicDs(q) ?? {};
      out.query = q.spec?.[TEXT_QUERY] ?? q.spec ?? {};
      out.refresh = Math.max(0, REFRESH.indexOf(s.refresh ?? 'never'));
      out.regex = s.regex ?? '';
      out.sort = Math.max(0, SORT.indexOf(s.sort ?? 'disabled'));
      break;
    }
    case 'DatasourceVariable':
      out.query = s.pluginId ?? '';
      out.regex = s.regex ?? '';
      break;
    case 'AdhocVariable':
      out.datasource = classicDs(v) ?? {};
      out.filters = s.filters ?? [];
      Object.assign(out, s.baseFilters?.length ? { baseFilters: s.baseFilters } : {});
      Object.assign(out, s.defaultKeys?.length ? { defaultKeys: s.defaultKeys } : {});
      Object.assign(out, s.enableGroupBy ? { enableGroupBy: true } : {});
      break;
    case 'GroupByVariable':
      out.datasource = classicDs(v) ?? {};
      break;
    case 'SwitchVariable':
      out.current = { text: s.current, value: s.current };
      out.options = [s.enabledValue, s.disabledValue].map((value) => ({ text: value, value }));
      break;
    case 'IntervalVariable':
      Object.assign(out, { query: s.query ?? '', auto: s.auto, auto_min: s.auto_min, auto_count: s.auto_count });
      break;
    default:
      out.query = s.query ?? '';
  }
  return out;
}
