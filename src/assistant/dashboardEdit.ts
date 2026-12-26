// Applies an edit of a dashboard's classic JSON to Grafana's own v2 spec.
//
// The classic form shows less than the spec holds, so the spec is never rebuilt
// from it. The JSON before and after the edit are compared, and only the
// differences are applied to the spec: library panels, repeats, tabs, show/hide
// rules, unusual variables and settings nobody asked to change stay as they were.
// What can't be applied safely is an error for the model, not a guess.

import {
  ClassicView,
  DatasourceTypeOf,
  Json,
  PanelGroup,
  TypeResolver,
  annotation,
  assignIds,
  checkLayout,
  classicView,
  dashboardLink,
  dashboardSettings,
  flatPanels,
  gridItem,
  groupPanels,
  isMixed,
  isRow,
  list,
  mapLayout,
  panelElement,
  panelQuery,
  rowSpec,
  transformation,
  unsupportedVariable,
  v2ToClassic,
  variable,
} from './dashboardJson';

export interface EditResult {
  spec: Json;
  /** False when the edit changes nothing in the dashboard. */
  changed: boolean;
  /** What the edit did beyond the obvious (removed panels, new ids, ...), for the model to check. */
  notes: string[];
  /** Requested changes Grafana has no place for, as paths. */
  ignored: string[];
}

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Same content; the order of keys doesn't matter and undefined means not there. */
export function same(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => same(x, b[i]));
  }
  return isObject(a) && isObject(b) && [...Object.keys(a), ...Object.keys(b)].every((k) => same(a[k], b[k]));
}

/** Applies to `original` what changed between `before` and `after`; the rest of it stays. */
function applyChanges(original: any, before: any, after: any): any {
  if (same(before, after)) {
    return original;
  }
  if (!isObject(original) || !isObject(before) || !isObject(after)) {
    return after;
  }
  const out = { ...original };
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const value = applyChanges(original[key], before[key], after[key]);
    if (value === undefined) {
      delete out[key];
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * The same for a list. `original` holds the v2 form of each `before` item. An
 * item is recognised by being unchanged, then by its key, then (when none was
 * added or removed) by its place.
 */
function applyListChanges(
  original: Json[],
  before: Json[],
  after: Json[],
  keyOf: (item: Json) => unknown,
  convert: (item: Json) => Json | null,
  /** The same for a `before` item, where what surrounds it (e.g. the panel's data source) matters. */
  convertOld = convert
): Json[] {
  const free = new Set(before.keys());
  const match = new Array<number | undefined>(after.length).fill(undefined);
  const pass = (matches: (i: number, j: number) => boolean) =>
    after.forEach((_, j) => {
      if (match[j] === undefined) {
        match[j] = [j, ...free].find((i) => free.has(i) && matches(i, j));
        if (match[j] !== undefined) {
          free.delete(match[j]!);
        }
      }
    });
  pass((i, j) => same(before[i], after[j]));
  pass((i, j) => keyOf(before[i]) !== undefined && keyOf(before[i]) === keyOf(after[j]));
  if (before.length === after.length) {
    pass((i, j) => i === j);
  }
  return after.flatMap((item, j) => {
    const i = match[j];
    if (i !== undefined && same(before[i], item)) {
      return [original[i]];
    }
    const converted = convert(item);
    if (!converted || i === undefined) {
      return converted ?? [];
    }
    const old = convertOld(before[i]);
    // Another kind (e.g. a custom variable made a query one) shares nothing with the old one.
    return [old && old.kind === converted.kind ? applyChanges(original[i], old, converted) : converted];
  });
}

const label = (p: Json) => `${p.id} "${p.title ?? ''}"`;

/** Where a panel is and how it repeats: part of the layout, not of the panel. */
const PLACE = ['gridPos', 'repeat', 'repeatDirection', 'maxPerRow'];
function content(p: Json): Json {
  const out = { ...p };
  PLACE.forEach((k) => delete out[k]);
  return out;
}

/**
 * Changing only a panel's own data source means its queries, which each name
 * theirs, move with it. Grafana stores only what the queries name, so a change
 * that reaches none of them is worth a note.
 */
function followPanelDatasource(before: Json, after: Json, notes: string[]): Json {
  if (!after.datasource || same(before.datasource, after.datasource)) {
    return after;
  }
  const old: Json[] = before.targets ?? [];
  const given = list(after.targets, `panel ${after.id}: targets`);
  if (isMixed(after.datasource)) {
    // The queries stay where they are; those that name nothing used the panel's until now.
    const targets = given.map((t) =>
      t.datasource || !before.datasource ? t : { ...t, datasource: before.datasource }
    );
    if (same(targets, old)) {
      notes.push(
        `Panel ${label(after)}: "-- Mixed --" itself changes nothing. Give each query its own "datasource" in "targets"; Grafana then mixes them.`
      );
    }
    return { ...after, targets };
  }
  // An edit that moves one of the queries itself means the others to stay with the data source they name.
  const oldTargets = new Map(old.map((t) => [t.refId, t]));
  const explicit = given.some(
    (t) => t.datasource && oldTargets.has(t.refId) && !same(t.datasource, oldTargets.get(t.refId)!.datasource)
  );
  const targets = given.map((t) =>
    !t.datasource || isMixed(t.datasource) || (!explicit && same(t.datasource, before.datasource))
      ? { ...t, datasource: after.datasource }
      : t
  );
  if (same(targets, old)) {
    notes.push(
      targets.length
        ? `Panel ${label(after)}: its data source was not changed, because each query names its own. Change "datasource" in its "targets".`
        : `Panel ${label(after)}: its data source was not changed, because it has no queries. Add "targets" first.`
    );
  }
  return { ...after, targets };
}

function editElement(original: Json, before: Json, after: Json, resolve: TypeResolver, notes: string[]): Json {
  const from = content(before);
  let to = content(after);
  if (same(from, to)) {
    return original;
  }
  if (original.kind !== 'Panel') {
    if (original.kind === 'LibraryPanel' && !to.libraryPanel && to.type) {
      notes.push(`Panel ${label(after)} is no longer linked to its library panel.`);
      return panelElement(to, resolve);
    }
    const changed = [...new Set([...Object.keys(from), ...Object.keys(to)])].filter(
      (k) => !same(from[k], to[k]) && !(original.kind === 'LibraryPanel' && (k === 'title' || k === 'libraryPanel'))
    );
    if (changed.length || !to.libraryPanel) {
      throw new Error(
        original.kind === 'LibraryPanel'
          ? `Panel ${label(before)} is a library panel: its query and look (${changed.join(', ') || 'libraryPanel'}) are shared by every dashboard that uses it and can't be changed from here. The user can edit it in Grafana, or unlink it first (panel menu > More > Unlink library panel)`
          : `Panel ${label(before)} is of a kind this tool can't change`
      );
    }
    return applyChanges(original, panelElement(from, resolve), panelElement(to, resolve));
  }
  if (to.libraryPanel) {
    return panelElement(to, resolve);
  }
  if (from.type !== to.type && from.pluginVersion === to.pluginVersion) {
    // The version belongs to the old panel type; empty means the installed one.
    delete to.pluginVersion;
  }
  to = followPanelDatasource(from, to, notes);
  // Queries and transformations are matched one by one, the rest of the panel field by field.
  const shell = (p: Json) => {
    const el = panelElement(p, resolve);
    delete el.spec.data.spec.queries;
    delete el.spec.data.spec.transformations;
    return el;
  };
  const out = applyChanges(original, shell(from), shell(to));
  const data = original.spec.data?.spec ?? {};
  const where = `panel ${after.id}`;
  // A query that names no data source uses Grafana's default one, whatever the panel's other queries use.
  const unnamed = new Set((from.targets ?? []).filter((t: Json) => !t.datasource).map((t: Json) => t.refId));
  return {
    ...out,
    spec: {
      ...out.spec,
      data: {
        ...out.spec.data,
        spec: {
          ...out.spec.data?.spec,
          queries: applyListChanges(
            data.queries ?? [],
            from.targets ?? [],
            list(to.targets, `${where}: targets`),
            (t) => t.refId,
            (t) => panelQuery(t, !t.datasource && unnamed.has(t.refId) ? undefined : to.datasource, resolve),
            (t) => panelQuery(t, undefined, resolve)
          ),
          transformations: applyListChanges(
            data.transformations ?? [],
            from.transformations ?? [],
            list(to.transformations, `${where}: transformations`),
            () => undefined,
            transformation
          ),
        },
      },
    },
  };
}

/** What a layout says about its panels, to see whether an edit touched it at all. */
const arrangement = (groups: PanelGroup[]) =>
  groups.map((g) => ({
    row: g.row && { id: g.row.id, ...rowSpec(g.row) },
    items: g.items.map(({ panel, pos }) => gridItem(panel, String(panel.id), pos)),
  }));

/** Changes one grid, or rows of grids: the layouts classic JSON can show. */
function editGrid(layout: Json, view: ClassicView, after: Json, nameOf: (id: number) => string, notes: string[]): Json {
  const oldGroups = groupPanels(view.dash);
  const oldPlaces = new Map(oldGroups.flatMap((g) => g.items.map((i) => [i.panel.id, { ...i, row: g.row }] as const)));
  const known = new Set(flatPanels(view.dash).map((p) => p.id));
  const headers = list(after.panels, 'panels').filter(isRow);
  // Right below a row's last panel is where the next header is: a new panel there belongs to the
  // upper row, unless that one is closed and would hide it.
  const groups = groupPanels(
    after,
    (p) => {
      const above = headers.filter((r) => r.gridPos?.y < p.gridPos.y).sort((a, b) => b.gridPos.y - a.gridPos.y)[0];
      if (!known.has(p.id)) {
        return !above?.collapsed;
      }
      // So does a panel of that row that was moved there.
      const old = oldPlaces.get(p.id);
      return (
        old !== undefined &&
        old.row?.id === above?.id &&
        Boolean(old.panel.gridPos) &&
        old.panel.gridPos.y !== p.gridPos.y
      );
    },
    (r) => !view.rows.has(r.id)
  );
  if (same(arrangement(oldGroups), arrangement(groups))) {
    return layout;
  }
  const rows: Json[] = layout.spec?.rows ?? [];
  const oldItems = new Map<string, Json>(
    [layout, ...rows.map((r) => r.spec.layout)].flatMap((l) =>
      (l?.spec?.items ?? []).map((i: Json) => [i.spec.element.name, i] as const)
    )
  );
  const items = (g: PanelGroup) =>
    g.items.map(({ panel, pos }) => {
      const name = nameOf(panel.id);
      const old = oldPlaces.get(panel.id);
      const item = gridItem(panel, name, pos);
      if (view.rows.size && (!old || old.row?.id !== g.row?.id)) {
        const where = g.row
          ? `in row "${g.row.title ?? ''}"${g.row.collapsed ? ' (closed, so the panel is hidden)' : ''}`
          : 'above the first row';
        notes.push(`${old ? 'Panel' : 'New panel'} ${label(panel)} is now ${where}.`);
      }
      return old && oldItems.has(name)
        ? applyChanges(oldItems.get(name), gridItem(old.panel, name, old.pos), item)
        : item;
    });
  const grid = (original: Json | undefined, g: PanelGroup): Json => ({
    ...(original ?? { kind: 'GridLayout' }),
    spec: { ...original?.spec, items: items(g) },
  });
  // The first row may be one without a header: the panels above the others.
  const top: Json | undefined = rows[0]?.spec.hideHeader ? rows[0] : undefined;
  if (!groups.length || (!top && !groups.some((g) => g.row))) {
    return grid(layout.kind === 'GridLayout' ? layout : undefined, groups[0] ?? { row: null, items: [] });
  }
  const oldRows = new Map(oldGroups.flatMap((g) => (g.row ? [[g.row.id, g.row] as const] : [])));
  return {
    kind: 'RowsLayout',
    spec: {
      ...(layout.kind === 'RowsLayout' ? layout.spec : {}),
      rows: groups.map((g) => {
        const original = g.row ? rows[view.rows.get(g.row.id) ?? -1] : top;
        const spec = g.row ? rowSpec(g.row) : { title: '', collapse: false, hideHeader: true };
        const kept =
          g.row && original ? applyChanges(original.spec, rowSpec(oldRows.get(g.row.id)!), spec) : original?.spec;
        return {
          kind: 'RowsLayoutRow',
          spec: {
            ...(kept ?? spec),
            layout: grid(original?.spec.layout, g),
          },
        };
      }),
    },
  };
}

/** Changes a layout classic JSON can't show (tabs, auto grids, ...), given as the v2 `layout` object. */
function editLayout(
  original: Json,
  view: ClassicView,
  after: Json,
  panels: Json[],
  nameOf: (id: number) => string
): Json {
  const ids = new Set(panels.map((p) => `panel-${p.id}`));
  if (after.layout && !isObject(after.layout)) {
    throw new Error('"layout" must be the v2 layout object');
  }
  if (view.dash.layout) {
    const old = new Map(flatPanels(view.dash).map((p) => [p.id, p]));
    const moved = panels.find((p) => old.has(p.id) && PLACE.some((k) => p[k] !== undefined));
    if (moved || list(after.panels, 'panels').some(isRow)) {
      throw new Error(
        `${moved ? `Panel ${label(moved)} can't be moved, resized or repeated with ${PLACE.filter((k) => moved[k] !== undefined).join(', ')}` : "Row panels can't be added here"}: this dashboard is laid out by "layout" (a ${original.kind}). Change "layout" instead, e.g. move the panel's item to another tab's "items" list`
      );
    }
  }
  // Panels that are gone leave the layout too.
  const removed = new Set([...view.names.keys()].map((id) => `panel-${id}`).filter((n) => !ids.has(n)));
  const wanted = mapLayout(after.layout ?? view.dash.layout, (name) => (removed.has(name) ? null : name));
  checkLayout(wanted, panels);
  return same(wanted, view.dash.layout) ? original : mapLayout(wanted, (name) => nameOf(Number(name.slice(6))));
}

/** Fields of dashboard JSON that say nothing about how it looks; the live dashboard keeps its own. */
const NOT_CONTENT =
  /^\/(id|uid|version|schemaVersion|iteration|gnetId|style|revision|snapshot|_[^/]*)$|^\/panels\/id=\d+\/(id|pluginVersion|gridPos|datasource|panels|_[^/]*)$|\/(current|options|useTags|tagsQuery|error|datasource)$/;

const isEmpty = (v: unknown) =>
  v === undefined || v === null || v === false || v === '' || (typeof v === 'object' && Object.keys(v).length === 0);

/** Paths that were changed in `after` but are not in `result`: things Grafana has no place for. */
export function lostChanges(before: any, after: any, result: any, path = ''): string[] {
  if (same(before, after) || same(after, result) || (path && NOT_CONTENT.test(path))) {
    return [];
  }
  if (isObject(after) && isObject(result)) {
    return Object.keys(after).flatMap((k) =>
      lostChanges(isObject(before) ? before[k] : undefined, after[k], result[k], `${path}/${k}`)
    );
  }
  if (path === '/panels' && Array.isArray(after) && Array.isArray(result)) {
    const byId = (all: any, id: unknown) => (Array.isArray(all) ? all : []).find((p: Json) => p.id === id);
    return flatPanels({ panels: after }).flatMap((p) =>
      lostChanges(byId(before, p.id), p, byId(result, p.id), `/panels/id=${p.id}`)
    );
  }
  if (Array.isArray(after) && Array.isArray(result) && after.length === result.length) {
    return after.flatMap((v, i) => lostChanges(before?.[i], v, result[i], `${path}/${i}`));
  }
  // A different value is Grafana's way of writing it; only a missing one is lost.
  return isEmpty(result) && !isEmpty(after) ? [path] : [];
}

/**
 * Applies an edited classic JSON (made from `v2ToClassic(spec)`) to `spec`.
 * Throws a plain-language Error when the edit can't be applied.
 */
export function editSpec(
  spec: Json,
  edited: Json,
  typeOf: DatasourceTypeOf = () => undefined,
  /** Called with the edited JSON and the ids of the panels that were there before, to complete new panels. */
  prepare?: (dash: Json, existing: Set<number>) => void
): EditResult {
  const view = classicView(spec);
  const before = view.dash;
  const after: Json = JSON.parse(JSON.stringify(edited));
  // A type left over from the old data source is wrong for the new one.
  const resolve: TypeResolver = (ds) => (ds.uid ? typeOf(ds.uid) : undefined) ?? ds.type ?? '';
  const notes: string[] = [];

  const oldPanels = new Map(flatPanels(before).map((p) => [p.id, p]));
  const panels = flatPanels(after);
  const givenIds = panels.map((p) => p.id);
  assignIds(panels, oldPanels.keys(), (p) => same(p, oldPanels.get(p.id)));
  panels.forEach((p, i) => {
    if (givenIds[i] !== undefined && givenIds[i] !== null && String(givenIds[i]) !== String(p.id)) {
      notes.push(`Panel "${p.title ?? ''}" got id ${p.id}, because id ${givenIds[i]} can't be used for it.`);
    }
    const old = oldPanels.get(p.id);
    if (old?.gridPos) {
      p.gridPos = { ...old.gridPos, ...p.gridPos };
    }
  });
  const rows = list(after.panels, 'panels').filter(isRow);
  const oldRows = new Map<number, Json>(before.panels.filter(isRow).map((r: Json) => [r.id, r]));
  assignIds(rows, [...view.rows.keys(), ...panels.map((p) => p.id)], (r) => same(r, oldRows.get(r.id)));
  rows.forEach((r) => {
    const old = oldRows.get(r.id);
    if (old?.gridPos) {
      r.gridPos = { ...old.gridPos, ...r.gridPos };
    }
  });
  prepare?.(after, new Set(oldPanels.keys()));

  // Elements: unchanged panels keep theirs as it is.
  const taken = new Set(Object.keys(spec.elements ?? {}));
  const names = new Map(view.names);
  const nameOf = (id: number) => {
    if (!names.has(id)) {
      let name = `panel-${id}`;
      while (taken.has(name)) {
        name += '-new';
      }
      taken.add(name);
      names.set(id, name);
    }
    return names.get(id)!;
  };
  const elements: Json = {};
  for (const p of panels) {
    const old = oldPanels.get(p.id);
    const name = nameOf(p.id);
    elements[name] = old ? editElement(spec.elements[name], old, p, resolve, notes) : panelElement(p, resolve);
  }
  const gone = (from: Json[], still: Json[], keyOf: (x: Json) => unknown) =>
    from.filter((x) => !still.some((y) => keyOf(y) === keyOf(x)));
  const removedPanels = gone([...oldPanels.values()], panels, (p) => p.id);
  if (removedPanels.length) {
    notes.push(`Removed ${removedPanels.length === 1 ? 'panel' : 'panels'}: ${removedPanels.map(label).join(', ')}.`);
  }

  const layout = spec.layout ?? { kind: 'GridLayout', spec: { items: [] } };
  const newLayout =
    before.layout || after.layout
      ? editLayout(layout, view, after, panels, nameOf)
      : editGrid(layout, view, after, nameOf, notes);

  const oldVariables: Json[] = before.templating?.list ?? [];
  const variables = list(after.templating?.list, 'templating.list');
  const oldAnnotations: Json[] = before.annotations?.list ?? [];
  const annotations = list(after.annotations?.list, 'annotations.list');
  for (const [what, removed] of [
    ['variables', gone(oldVariables, variables, (v) => v.name)],
    ['annotations', gone(oldAnnotations, annotations, (a) => a.name).filter((a) => !a.builtIn)],
  ] as const) {
    if (removed.length) {
      notes.push(`Removed ${what}: ${removed.map((x) => x.name).join(', ')}.`);
    }
  }
  const newAnnotations = applyListChanges(
    spec.annotations ?? [],
    oldAnnotations,
    annotations,
    (a) => a.name,
    (a) => annotation(a, resolve)
  );
  if (!annotations.some((a) => a.builtIn)) {
    // Grafana's own annotation layer can be turned off, not removed.
    newAnnotations.unshift(...(spec.annotations ?? []).filter((a: Json) => a.spec?.builtIn));
  }
  const oldByName = new Map(oldVariables.map((v) => [v.name, v]));
  const next: Json = {
    ...applyChanges(spec, dashboardSettings(before), dashboardSettings(after)),
    links: applyListChanges(
      spec.links ?? [],
      before.links,
      list(after.links, 'links'),
      (l) => l.title || undefined,
      dashboardLink
    ),
    annotations: newAnnotations,
    variables: applyListChanges(
      spec.variables ?? [],
      oldVariables,
      variables.map((v) => followQuery(v, oldByName.get(v.name))),
      (v) => v.name,
      (v) => {
        const converted = variable(v, resolve);
        if (!converted) {
          throw new Error(unsupportedVariable(v));
        }
        return converted;
      }
    ),
    elements,
    layout: newLayout,
  };
  return { spec: next, changed: !same(next, spec), notes, ignored: lostChanges(before, after, v2ToClassic(next)) };
}

/** Constants and text boxes keep their value twice; changing `query` alone means the value. */
function followQuery(v: Json, old: Json | undefined): Json {
  return old && (v.type === 'constant' || v.type === 'textbox') && v.query !== old.query && same(v.current, old.current)
    ? { ...v, current: undefined }
    : v;
}

/** Completes a whole dashboard sent by the model: settings it left out stay as they are. */
export function fillWholeDashboard(before: Json, sent: Json): Json {
  const given = Object.fromEntries(Object.entries(sent).filter(([, v]) => v !== undefined && v !== null));
  const out: Json = { ...before, ...given };
  for (const key of ['time', 'timepicker', 'templating', 'annotations']) {
    if (isObject(before[key]) && isObject(given[key])) {
      out[key] = { ...before[key], ...given[key] };
    }
  }
  return out;
}

const KNOWN = {
  spec: 'annotations cursorSync description editable elements layout links liveNow preload revision tags timeSettings title variables preferences',
  section: 'title collapse hideHeader fillScreen conditionalRendering repeat layout variables',
};

/**
 * Whether Grafana's own check of a spec would drop parts of it: it removes keys
 * its check doesn't know, although GET_SPEC returns them (13.4: `prompts`, and
 * the annotations of a row or tab).
 */
export function checkDropsParts(spec: Json): boolean {
  const unknown = (o: Json, known: string) => Object.keys(o ?? {}).some((k) => !known.split(' ').includes(k));
  const inLayout = (layout: any): boolean =>
    [...(layout?.spec?.rows ?? []), ...(layout?.spec?.tabs ?? [])].some(
      (s: Json) => unknown(s.spec, KNOWN.section) || inLayout(s.spec?.layout)
    );
  return unknown(spec, KNOWN.spec) || inLayout(spec.layout);
}
