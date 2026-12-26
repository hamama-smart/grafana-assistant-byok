import { chartFromArgs } from './chart';

const typeOf = (uid: string) => ({ p: 'prometheus', s: 'grafana-postgresql-datasource' })[uid];

describe('chartFromArgs', () => {
  it('makes a chart with a fixed time range', () => {
    const spec = chartFromArgs({ title: 'CPU', datasourceUid: 'p', queries: [{ expr: 'up' }], from: 'now-6h' }, typeOf);
    if (typeof spec === 'string') {
      throw new Error(spec);
    }
    expect(spec).toMatchObject({
      type: 'timeseries',
      queries: [{ expr: 'up', refId: 'A', range: true, datasource: { uid: 'p', type: 'prometheus' } }],
    });
    expect(Math.round((spec.to - spec.from) / 3600000)).toBe(6);
  });

  it('keeps the format the model chose for SQL', () => {
    const spec = chartFromArgs({ datasourceUid: 's', queries: [{ rawSql: 'select 1', format: 'table' }] }, typeOf);
    expect(spec).toMatchObject({ queries: [{ format: 'table', rawQuery: true }] });
  });

  it('says what is wrong', () => {
    expect(chartFromArgs({ datasourceUid: 'nope', queries: [{}] }, typeOf)).toMatch(/no data source/);
    expect(chartFromArgs({ datasourceUid: 'p', queries: [] }, typeOf)).toMatch(/at least one query/);
    expect(chartFromArgs({ datasourceUid: 'p', queries: [{ expr: 'up' }], from: 'now', to: 'now-1h' }, typeOf)).toMatch(
      /time range/
    );
  });
});
