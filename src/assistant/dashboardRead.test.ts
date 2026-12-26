import { dashboardOutline, readPanels, readPart } from './dashboardRead';

const panels = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: i + 1, type: 'stat', title: `P${i + 1}`, targets: ['x'.repeat(500)] }));

describe('reading large dashboards', () => {
  it('outlines every panel, without their content', () => {
    const out = dashboardOutline({ title: 'Big', panels: panels(60) }, 19000);
    expect(out.title).toBe('Big');
    expect(out.panels).toHaveLength(60);
    expect(out.panels[59]).toEqual({ id: 60, type: 'stat', title: 'P60' });
  });

  it('stays within the limit however many panels there are, and says how many are not listed', () => {
    const out = dashboardOutline({ title: 'Huge', panels: panels(2000) }, 19000);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(19000);
    expect(out.panels.length + out.notListed).toBe(2000);
  });

  it('returns whole panels only, naming those that are missing or do not fit', () => {
    const out = readPanels({ panels: panels(10) }, [2, '3', 99, 4], 1700);
    expect(out.panels.map((p: { id: number }) => p.id)).toEqual([2, 3]);
    expect(out.notFound).toEqual([99]);
    expect(out.didNotFit.map((p: { id: number }) => p.id)).toEqual([4]);
  });

  it('lists the parts of a value that is too large', () => {
    expect(readPart({ a: 1 }, '/x', 1000)).toEqual({ path: '/x', value: { a: 1 } });
    const out = readPart(panels(3), '/panels', 1000);
    expect(out.readOneOfThese.map((p: { path: string }) => p.path)).toEqual([
      '/panels/id=1',
      '/panels/id=2',
      '/panels/id=3',
    ]);
  });
});
