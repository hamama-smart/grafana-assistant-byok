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
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new DOMException('Aborted', 'AbortError'));
    });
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

/** Finds a panel by id ("3", "panel-3") or title (exact, then partial; case-insensitive). */
export function findPanel(panels: PanelInfo[], query: string): PanelInfo | undefined {
  const q = query.trim().toLowerCase();
  const id = q.replace(/^panel-/, '');
  return (
    panels.find((p) => p.id === id) ??
    panels.find((p) => p.title.toLowerCase() === q) ??
    panels.find((p) => p.title.toLowerCase().includes(q))
  );
}

function dashboardTitle(): string {
  return document.title.replace(/ - Dashboards - Grafana$| - Grafana$/, '');
}

async function settle(signal?: AbortSignal) {
  await waitFor(() => document.querySelectorAll(LOADING).length === 0, 10000, signal);
  await sleep(400, signal);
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
      const panel = findPanel(panels, opts.panel);
      if (!panel) {
        throw new Error(
          `No panel matches "${opts.panel}". Panels: ${panels.map((p) => `${p.id}: ${p.title || '(untitled)'}`).join('; ')}`
        );
      }
      const body = document.querySelector<HTMLElement>(BODY);
      const scrollTop = body?.scrollTop ?? 0;
      panel.el.scrollIntoView({ block: 'center' });
      try {
        await settle(signal);
        return await render(panel.el, `panel "${panel.title || panel.id}" (id ${panel.id}) on dashboard "${title}"`);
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
    const grid =
      body?.querySelector<HTMLElement>('.react-grid-layout') ?? body ?? document.querySelector<HTMLElement>('main');
    if (!grid) {
      throw new Error('Could not find the dashboard on the page.');
    }
    return render(grid, `dashboard "${title}" (${panels.length} panels)`, opts.part);
  }
  if (opts.panel) {
    throw new Error('No dashboard is open. Open the dashboard first (open_dashboard), then look at the panel.');
  }
  const main = document.querySelector<HTMLElement>('main') ?? document.body;
  await sleep(300, signal);
  return render(main, `page "${document.title}" (${path})`, opts.part);
}
