// Screenshots of what the user sees, taken in the browser (no image renderer
// service needed): the open dashboard, one of its panels, or the current page.
// Grafana renders dashboard panels lazily, so the whole-dashboard capture first
// scrolls through the dashboard to render every panel.

import { locationService } from '@grafana/runtime';
import { toJpeg } from 'html-to-image';

export interface CaptureOptions {
  /** Panel title or id; the whole dashboard or page without it. */
  panel?: string;
  /** Which part of a tall dashboard, from 1. */
  part?: number;
}

export interface Capture {
  /** JPEG data URL. */
  dataUrl: string;
  width: number;
  height: number;
  /** What was captured, e.g. `panel "Water pH" on dashboard "Kit4"`. */
  description: string;
  /** Size of the picture relative to the screen (1 = not shrunk). */
  scale: number;
  /** Tall dashboards are captured in parts: which one this is, and how many there are. */
  part?: number;
  parts?: number;
}

const BODY = '[data-testid="data-testid DashboardSidebarSplitter body container"]';
const PANEL = '[data-viz-panel-key]';
const HEADER_PREFIX = 'data-testid Panel header ';
const LOADING = '[aria-label="Panel loading bar"]';
const MAX_WIDTH = 1400;
/** Models shrink larger pictures themselves, and then small text can't be read. */
const MAX_HEIGHT = 1500;
/** One picture may be this much smaller before a dashboard is split up. */
const MIN_FIT = 0.75;

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const stop = () => {
      clearTimeout(t);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    if (signal?.aborted) {
      // An abort that already happened sends no event.
      return reject(new DOMException('Aborted', 'AbortError'));
    }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });

async function waitFor(cond: () => boolean, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (cond()) {
      return true;
    }
    await sleep(150, signal);
  }
  return cond();
}

export interface PanelInfo {
  id: string;
  title: string;
  el: HTMLElement;
}

export function listPanels(root: ParentNode = document): PanelInfo[] {
  return [...root.querySelectorAll<HTMLElement>(PANEL)].map((el) => {
    const header = el.querySelector<HTMLElement>(`[data-testid^="${HEADER_PREFIX}"]`);
    const title = header?.getAttribute('data-testid')?.slice(HEADER_PREFIX.length) ?? '';
    // Grafana sets data-viz-panel-id/-key to "panel-<id>"; the dashboard JSON uses <id>.
    const id = (el.getAttribute('data-viz-panel-id') ?? el.getAttribute('data-viz-panel-key') ?? '').replace(
      /^panel-/,
      ''
    );
    return { id, title, el };
  });
}

/** Finds a panel by id ("3", "panel-3") or title (exact, then `partial`; case-insensitive). */
export function findPanel(panels: PanelInfo[], query: string, partial = true): PanelInfo | undefined {
  const q = query.trim().toLowerCase();
  const id = q.replace(/^panel-/, '');
  return (
    panels.find((p) => p.id === id) ??
    panels.find((p) => p.title.toLowerCase() === q) ??
    // Part of a title may be a number too, but a number asks for that one panel.
    (partial && !/^(panel-)?\d+$/.test(q) ? panels.find((p) => p.title.toLowerCase().includes(q)) : undefined)
  );
}

function dashboardTitle(): string {
  return document.title.replace(/ - Dashboards - Grafana$| - Grafana$/, '');
}

async function settle(signal?: AbortSignal) {
  await waitFor(() => document.querySelectorAll(LOADING).length === 0, 10000, signal);
  await sleep(400, signal);
}

/**
 * The part of the page that has all panels. Dashboards with rows or tabs have
 * a grid in each; there it is what holds them all, with the rows' titles.
 */
export function dashboardContent(panels: PanelInfo[], body: HTMLElement): HTMLElement {
  const holdsAll = (el: HTMLElement) => panels.every((p) => el.contains(p.el));
  let el = panels[0].el;
  while (el !== body && el.parentElement && (el === panels[0].el || !holdsAll(el))) {
    el = el.parentElement;
  }
  // A single panel's own box has no size of its own: take the grid it is in.
  const grid = el.closest<HTMLElement>('.react-grid-layout');
  el = grid && body.contains(grid) ? grid : el;
  // All rows, not only the open one that has the panels.
  for (let row = el.closest('.dashboard-row-wrapper'); row && body.contains(row);) {
    el = row.parentElement ?? el;
    row = el.closest('.dashboard-row-wrapper');
  }
  return el;
}

/** Scrolls through the dashboard so lazily rendered panels draw, then back. */
async function renderAllPanels(body: HTMLElement, signal?: AbortSignal) {
  const start = body.scrollTop;
  const step = Math.max(200, body.clientHeight - 100);
  for (let y = 0; y < body.scrollHeight && y < 20000; y += step) {
    body.scrollTop = y;
    await sleep(350, signal);
  }
  body.scrollTop = start;
}

/**
 * Splits `height` into parts of at most `max`, ending each below a whole panel
 * where one ends in its second half. `bottoms` are the panels' lower edges.
 */
export function splitHeight(height: number, max: number, bottoms: number[]): Array<{ top: number; height: number }> {
  const parts: Array<{ top: number; height: number }> = [];
  for (let top = 0; top < height;) {
    const end = Math.max(0, ...bottoms.filter((b) => b > top + max / 2 && b <= top + max));
    const bottom = height - top <= max ? height : end || top + max;
    parts.push({ top, height: bottom - top });
    top = bottom;
  }
  return parts;
}

async function render(target: HTMLElement, description: string, part = 1): Promise<Capture> {
  const width = Math.max(1, target.scrollWidth);
  const full = Math.max(1, target.scrollHeight);
  let scale = Math.min(1, MAX_WIDTH / width);
  let parts = [{ top: 0, height: full }];
  if (full * scale * MIN_FIT <= MAX_HEIGHT) {
    scale = Math.min(scale, MAX_HEIGHT / full);
  } else {
    const top = target.getBoundingClientRect().top;
    const bottoms = listPanels(target).map((p) => p.el.getBoundingClientRect().bottom - top);
    parts = splitHeight(full, MAX_HEIGHT / scale, bottoms);
  }
  if (part > parts.length) {
    throw new Error(`There is no part ${part}: it has ${parts.length}.`);
  }
  const shown = parts[part - 1];
  const backgroundColor = getComputedStyle(document.body).backgroundColor || '#111217';
  const dataUrl = await toJpeg(target, {
    quality: 0.82,
    pixelRatio: scale,
    width,
    height: shown.height,
    backgroundColor,
    skipFonts: true,
    // The copy that is drawn keeps its full height; a part shows it moved up.
    ...(parts.length > 1 ? { style: { height: `${full}px`, transform: `translateY(-${shown.top}px)` } } : {}),
    filter: (node) => !(node instanceof HTMLElement && node.hasAttribute('data-extension-sidebar')),
  });
  return {
    dataUrl,
    width: Math.round(width * scale),
    height: Math.round(shown.height * scale),
    description,
    scale,
    ...(parts.length > 1 ? { part, parts: parts.length } : {}),
  };
}

/** Takes a screenshot of the open dashboard (or one panel), or of the current page. */
export async function capturePage(opts: CaptureOptions, signal?: AbortSignal): Promise<Capture> {
  // Without the path Grafana may be served under (https://host/grafana/).
  const path = locationService.getLocation().pathname;
  const onDashboard = /^\/d\/|^\/dashboard\//.test(path);
  if (onDashboard) {
    await waitFor(() => document.querySelectorAll(PANEL).length > 0, 8000, signal);
  }
  const panels = listPanels();
  if (onDashboard && panels.length > 0) {
    const title = dashboardTitle();
    if (opts.panel) {
      const body = document.querySelector<HTMLElement>(BODY);
      const scrollTop = body?.scrollTop ?? 0;
      try {
        let panel = findPanel(panels, opts.panel, false);
        if (!panel) {
          // It may be further down, where nothing was drawn yet.
          if (body) {
            await renderAllPanels(body, signal);
          }
          const drawn = listPanels();
          panel = findPanel(drawn, opts.panel);
          if (!panel) {
            throw new Error(
              `No panel matches "${opts.panel}". Panels in closed rows and in other tabs aren't shown. Panels: ${drawn.map((p) => `${p.id}: ${p.title || '(untitled)'}`).join('; ')}`
            );
          }
        }
        panel.el.scrollIntoView({ block: 'center' });
        await settle(signal);
        return await render(
          panel.el,
          `panel "${panel.title || panel.id}" (id ${panel.id}) on dashboard "${title}"`,
          opts.part
        );
      } finally {
        if (body) {
          body.scrollTop = scrollTop;
        }
      }
    }
    const body = document.querySelector<HTMLElement>(BODY);
    if (body) {
      await renderAllPanels(body, signal);
    }
    await settle(signal);
    // Again, after scrolling: some may have been drawn only then.
    const drawn = listPanels(body ?? document);
    const shown = drawn.length ? drawn : panels;
    const scope = body ?? document.querySelector<HTMLElement>('main') ?? document.body;
    const tabs = [...scope.querySelectorAll('[role="tab"]')].filter((t) => !t.closest(PANEL));
    const what = `${shown.length} panels${tabs.length > 1 ? ' in the open tab; the other tabs are not in the picture' : ''}`;
    return render(dashboardContent(shown, scope), `dashboard "${title}" (${what})`, opts.part);
  }
  if (opts.panel) {
    throw new Error('No dashboard is open. Open the dashboard first (open_dashboard), then look at the panel.');
  }
  const main = document.querySelector<HTMLElement>('main') ?? document.body;
  await sleep(300, signal);
  return render(main, `page "${document.title}" (${path})`, opts.part);
}
