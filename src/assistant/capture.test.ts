import { toJpeg } from 'html-to-image';
import { capturePage, dashboardContent, findPanel, listPanels, splitHeight } from './capture';

jest.mock('html-to-image', () => ({ toJpeg: jest.fn(async () => 'data:,') }));
jest.mock('@grafana/runtime', () => ({
  // Grafana's own path, without the sub-path it may be served under.
  locationService: { getLocation: () => ({ pathname: '/d/abc/kit' }) },
}));

function panel(id: string, title: string) {
  // As Grafana 13 renders them: both attributes are "panel-<id>".
  return `<div data-viz-panel-key="panel-${id}" data-viz-panel-id="panel-${id}"><section data-testid="data-testid Panel header ${title}"></section></div>`;
}

describe('panel lookup', () => {
  beforeEach(() => {
    document.body.innerHTML =
      panel('2', 'Dissolved oxygen (mg/L)') + panel('7', 'Water pH') + panel('9', 'pH over time');
  });

  it('lists panels with ids and titles', () => {
    expect(listPanels().map((p) => [p.id, p.title])).toEqual([
      ['2', 'Dissolved oxygen (mg/L)'],
      ['7', 'Water pH'],
      ['9', 'pH over time'],
    ]);
  });

  it('finds by id, exact title, then partial title', () => {
    const panels = listPanels();
    expect(findPanel(panels, '9')?.title).toBe('pH over time');
    expect(findPanel(panels, 'panel-2')?.id).toBe('2');
    expect(findPanel(panels, 'water ph')?.id).toBe('7');
    expect(findPanel(panels, 'oxygen')?.id).toBe('2');
    expect(findPanel(panels, 'nothing')).toBeUndefined();
    expect(findPanel(panels, 'oxygen', false)).toBeUndefined();
  });

  it('takes a number for an id, not for a part of a title', () => {
    document.body.innerHTML = panel('7', 'Top 3 hosts') + panel('8', '404');
    expect(findPanel(listPanels(), '3')).toBeUndefined();
    expect(findPanel(listPanels(), 'panel-3')).toBeUndefined();
    expect(findPanel(listPanels(), '404')?.id).toBe('8');
  });
});

describe('capturePage', () => {
  const size = (el: Element, width: number, height: number) =>
    Object.defineProperties(el, { scrollWidth: { value: width }, scrollHeight: { value: height } });

  it('finds the panel when Grafana is served under a sub-path', async () => {
    window.history.pushState({}, '', '/grafana/d/abc/kit');
    document.body.innerHTML = panel('7', 'Water pH');
    const el = document.querySelector('[data-viz-panel-key]')!;
    el.scrollIntoView = jest.fn();
    size(el, 600, 300);
    expect(await capturePage({ panel: 'water ph' })).toMatchObject({ width: 600, height: 300, scale: 1 });
  });

  it('draws the panels further down before it takes one for missing, and prefers the exact title', async () => {
    document.body.innerHTML = `<div data-testid="data-testid DashboardSidebarSplitter body container">${panel('7', 'CPU per core')}</div>`;
    const body = document.body.firstElementChild as HTMLElement;
    Object.defineProperty(body, 'scrollHeight', { value: 500 });
    Element.prototype.scrollIntoView = jest.fn();
    let top = 40;
    Object.defineProperty(body, 'scrollTop', {
      get: () => top,
      set: (y: number) => {
        top = y;
        if (y >= 400 && !body.querySelector('[data-viz-panel-id="panel-9"]')) {
          body.insertAdjacentHTML('beforeend', panel('9', 'CPU'));
        }
      },
    });
    expect((await capturePage({ panel: 'cpu' })).description).toContain('panel "CPU" (id 9)');
    expect(top).toBe(40);
    await expect(capturePage({ panel: '3' })).rejects.toThrow(/No panel matches "3".*closed rows.*9: CPU/);
    expect(top).toBe(40);
  });

  it('captures the asked part of one tall panel', async () => {
    document.body.innerHTML = panel('7', 'Logs');
    const el = document.querySelector('[data-viz-panel-key]')!;
    size(el, 1400, 2300);
    el.scrollIntoView = jest.fn();
    expect(await capturePage({ panel: '7', part: 2 })).toMatchObject({ part: 2, parts: 2, height: 800 });
  });

  it('captures a tall dashboard in parts at a readable size', async () => {
    document.body.innerHTML = `<main>${panel('7', 'Water pH')}</main>`;
    size(document.querySelector('main')!, 1400, 9000);
    const shot = await capturePage({ part: 2 });
    expect(shot).toMatchObject({ width: 1400, height: 1500, scale: 1, part: 2, parts: 6 });
    expect((toJpeg as jest.Mock).mock.lastCall[1].style.transform).toBe('translateY(-1500px)');
    await expect(capturePage({ part: 7 })).rejects.toThrow('it has 6');
  });

  it('says that only the open tab is in the picture', async () => {
    const look = async (html: string) => {
      document.body.innerHTML = `<main>${html}</main>`;
      return (await capturePage({})).description;
    };
    expect(await look(panel('7', 'Water pH'))).toMatch(/\(1 panels\)$/);
    expect(await look(`<a role="tab">1</a><a role="tab">2</a>${panel('7', 'Water pH')}`)).toContain('open tab');
  });

  it('takes all rows of a dashboard, closed ones too, and the grid of one without rows', () => {
    const content = () => dashboardContent(listPanels(), document.querySelector('main')!).id;
    const grid = (id: string, ...panels: string[]) =>
      `<div class="react-grid-layout" id="${id}">${panels.map((p) => `<div>${p}</div>`).join('')}</div>`;
    const row = (inside: string) => `<div class="dashboard-row-wrapper"><h2>Row</h2>${inside}</div>`;
    const show = (html: string) => (document.body.innerHTML = `<main><div id="all">${html}</div></main>`);
    show(grid('one', panel('1', 'a'), panel('2', 'b')));
    expect(content()).toBe('one');
    show(grid('one', panel('1', 'a')));
    expect(content()).toBe('one');
    show(row(grid('one', panel('1', 'a'))) + row(grid('two', panel('2', 'b'))));
    expect(content()).toBe('all');
    show(row(grid('one', panel('1', 'a'), panel('2', 'b'))) + row(''));
    expect(content()).toBe('all');
    // Auto grids have no element that names them.
    show(`<div>${panel('1', 'a')}</div><div>${panel('2', 'b')}</div>`);
    expect(content()).toBe('all');
  });

  it('splits between panels where it can', () => {
    expect(splitHeight(2500, 1000, [400, 800, 1200, 1700, 2500])).toEqual([
      { top: 0, height: 800 },
      { top: 800, height: 900 },
      { top: 1700, height: 800 },
    ]);
    expect(splitHeight(1500, 1000, [1500])).toEqual([
      { top: 0, height: 1000 },
      { top: 1000, height: 500 },
    ]);
  });
});
