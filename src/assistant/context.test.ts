import { contextForPrompt, contextFromLocation, contextLabel, sameContext, suggestions } from './context';

describe('contextFromLocation', () => {
  it('reads dashboards and panels from the URL', () => {
    expect(contextFromLocation('/d/abc123/web-servers', '')).toEqual({ kind: 'dashboard', dashboardUid: 'abc123' });
    expect(contextFromLocation('/d/abc123', '?viewPanel=panel-3')).toEqual({
      kind: 'panel',
      dashboardUid: 'abc123',
      panelId: 3,
    });
    expect(contextFromLocation('/d/abc123', '?editPanel=7')).toEqual({
      kind: 'panel',
      dashboardUid: 'abc123',
      panelId: 7,
    });
  });
  it('knows Explore and Alerting, and nothing else', () => {
    expect(contextFromLocation('/explore', '?left=x')).toEqual({ kind: 'explore' });
    expect(contextFromLocation('/alerting/list', '')).toEqual({ kind: 'alerting' });
    expect(contextFromLocation('/', '')).toBeNull();
    expect(contextFromLocation('/dashboards', '')).toBeNull();
  });
});

describe('context text', () => {
  const panel = {
    kind: 'panel' as const,
    dashboardUid: 'u1',
    dashboardTitle: 'Web servers',
    panelId: 3,
    panelTitle: 'CPU usage',
  };
  it('labels the chip', () => {
    expect(contextLabel(panel)).toBe('CPU usage · Web servers');
    expect(contextLabel({ kind: 'dashboard', dashboardUid: 'u1' })).toBe('This dashboard');
  });
  it('tells the model what "this" refers to', () => {
    expect(contextForPrompt(panel)).toContain('uid u1');
    expect(contextForPrompt(panel)).toContain('(id 3)');
    expect(contextForPrompt({ kind: 'dashboard', dashboardUid: 'u1', dashboardTitle: 'Web servers' })).toContain(
      '"Web servers" (uid u1)'
    );
  });
  it('suggests prompts that fit the page', () => {
    expect(suggestions(panel)[0]).toMatch(/panel/);
    expect(suggestions({ kind: 'dashboard', dashboardUid: 'u1' })[0]).toMatch(/dashboard/);
    expect(suggestions(null).length).toBeGreaterThan(2);
  });
  it('compares contexts', () => {
    expect(sameContext(panel, { ...panel })).toBe(true);
    expect(sameContext(panel, null)).toBe(false);
  });
});
