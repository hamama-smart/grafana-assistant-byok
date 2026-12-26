// Large dashboards don't fit in one tool result. Instead of cutting their JSON
// in the middle, the model gets an outline with every panel in it, and reads
// the parts it needs (panels by id, or any path).

import type { Json } from './dashboardJson';

const size = (v: unknown) => JSON.stringify(v)?.length ?? 0;

const NOTE =
  'This dashboard is too large to show whole: this is an outline. Read panels in full with get_current {panel_ids: [...]}, or any part with {path: "/templating/list/0"}. Change it with edit_dashboard operations, not by sending the whole JSON.';

/** The dashboard without the panels' and variables' content, as valid JSON of at most about `max` characters. */
export function dashboardOutline(dash: Json, max: number): Json {
  const { panels = [], templating, annotations, ...settings } = dash;
  const brief = (keys: string[]) => (item: Json) =>
    Object.fromEntries(keys.filter((k) => item[k] !== undefined).map((k) => [k, item[k]]));
  const outline: Json = {
    _outline: NOTE,
    ...settings,
    ...(templating ? { templating: { list: templating.list.map(brief(['name', 'type', 'label'])) } } : {}),
    ...(annotations ? { annotations: { list: annotations.list.map(brief(['name', 'enable'])) } } : {}),
    panels: panels.map(brief(['id', 'type', 'title', 'gridPos', 'repeat', 'libraryPanel', 'collapsed'])),
  };
  if (size(outline) <= max) {
    return outline;
  }
  // Hundreds of panels: one short text each, then as many of them as fit.
  const lines: string[] = panels.map((p: Json) => `${p.id} ${p.type ?? 'library panel'}: ${p.title ?? ''}`);
  const short: Json = { _outline: NOTE, title: dash.title, panelCount: panels.length, panels: [] as string[] };
  let used = size(short) + 100;
  for (const line of lines) {
    used += size(line) + 1;
    if (used > max) {
      short.notListed = lines.length - short.panels.length;
      break;
    }
    short.panels.push(line);
  }
  return short;
}

/** Whole panels by id, as many as fit; the result says which didn't. */
export function readPanels(dash: Json, ids: unknown[], max: number): Json {
  const panels: Json[] = [];
  const missing: unknown[] = [];
  const tooLarge: Array<{ id: number; characters: number }> = [];
  let used = 300;
  for (const id of ids) {
    const p = (dash.panels ?? []).find((x: Json) => String(x.id) === String(id));
    if (!p) {
      missing.push(id);
    } else if (used + size(p) > max) {
      tooLarge.push({ id: p.id, characters: size(p) });
    } else {
      used += size(p);
      panels.push(p);
    }
  }
  return {
    panels,
    ...(missing.length ? { notFound: missing } : {}),
    ...(tooLarge.length
      ? { didNotFit: tooLarge, hint: 'Ask for these alone, or read parts with path, e.g. "/panels/id=4/targets".' }
      : {}),
  };
}

/** One value of the dashboard, or, when it is too large, the parts it has and their sizes. */
export function readPart(value: unknown, path: string, max: number): Json {
  if (size(value) <= max - 200) {
    return { path, value };
  }
  if (typeof value === 'string') {
    return { path, value: value.slice(0, max / 2), cutAfter: max / 2, characters: value.length };
  }
  const parts = Object.entries(value as Json).map(([k, v]) => ({
    path: `${path}/${Array.isArray(value) && v?.id !== undefined ? `id=${v.id}` : k.replace(/~/g, '~0').replace(/\//g, '~1')}`,
    characters: size(v),
  }));
  return { path, tooLarge: size(value), readOneOfThese: parts.slice(0, 200) };
}
