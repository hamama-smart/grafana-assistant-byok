// show_chart: the assistant shows the user a live chart inside its answer. The
// queries run through Grafana's own data source plugins, as in a panel.

import {
  DataFrame,
  DataQuery,
  FieldType,
  LoadingState,
  PanelData,
  TimeRange,
  dateMath,
  dateTime,
  getDisplayProcessor,
  getFieldDisplayName,
} from '@grafana/data';
import { createQueryRunner, config, getDataSourceSrv } from '@grafana/runtime';
import type { ToolResult } from './agent';
import type { ClientTool } from './clientTools';

export const CHART_TYPES = ['timeseries', 'barchart', 'bargauge', 'gauge', 'stat', 'piechart', 'table'] as const;
export type ChartType = (typeof CHART_TYPES)[number];

export interface ChartSpec {
  title: string;
  type: ChartType;
  datasource: { uid: string; type: string };
  queries: Array<Record<string, unknown> & { refId: string }>;
  /** Fixed when the chart is made (ms), so an old conversation still shows what was discussed. */
  from: number;
  to: number;
  unit?: string;
  decimals?: number;
  stacked?: boolean;
}

export const CHART_TOOL = 'show_chart';
const MAX_SERIES_IN_SUMMARY = 12;
const TIMEOUT_MS = 60000;

export function toTimeRange(from: number, to: number): TimeRange {
  const range = { from: dateTime(from), to: dateTime(to) };
  return { ...range, raw: range };
}

function parseTime(value: unknown, fallback: string, roundUp: boolean): number | null {
  const text = typeof value === 'string' && value.trim() ? value.trim() : fallback;
  const t = /^\d{12,}$/.test(text) ? dateTime(Number(text)) : dateMath.toDateTime(text, { roundUp });
  return t?.isValid() ? t.valueOf() : null;
}

/** Checks the model's arguments and turns them into a chart, or says what is wrong. */
export function chartFromArgs(
  args: Record<string, unknown>,
  typeOf: (uid: string) => string | undefined
): ChartSpec | string {
  const uid = typeof args.datasourceUid === 'string' ? args.datasourceUid : '';
  const dsType = uid ? typeOf(uid) : undefined;
  if (!dsType) {
    return `There is no data source with the UID "${uid}". Find it with list_datasources.`;
  }
  const raw = Array.isArray(args.queries) ? args.queries : [];
  const queries = raw.filter((q): q is Record<string, unknown> => Boolean(q) && typeof q === 'object');
  if (!queries.length) {
    return 'queries must have at least one query object, written as in a panel (e.g. {"expr": "up"} for Prometheus, {"rawSql": "…", "format": "time_series"} for SQL).';
  }
  const from = parseTime(args.from, 'now-1h', false);
  const to = parseTime(args.to, 'now', true);
  if (from === null || to === null || from >= to) {
    return 'from and to must be a valid time range, e.g. "now-6h" and "now", or ISO times.';
  }
  const type = CHART_TYPES.find((t) => t === args.type) ?? 'timeseries';
  return {
    title: typeof args.title === 'string' && args.title.trim() ? args.title.trim() : 'Chart',
    type,
    datasource: { uid, type: dsType },
    queries: queries.map((q, i) => ({
      ...(dsType === 'prometheus' ? { range: true, instant: false, legendFormat: '__auto' } : {}),
      ...(typeof q.rawSql === 'string' ? { rawQuery: true, editorMode: 'code', format: 'time_series' } : {}),
      ...q,
      refId: typeof q.refId === 'string' && q.refId ? q.refId : String.fromCharCode(65 + (i % 26)),
      datasource: { uid, type: dsType },
    })),
    from,
    to,
    unit: typeof args.unit === 'string' && args.unit ? args.unit : undefined,
    decimals: typeof args.decimals === 'number' ? args.decimals : undefined,
    stacked: args.stacked === true || undefined,
  };
}

/** Runs the chart's queries once. Rejects with the data source's message when they fail. */
export async function runChart(spec: ChartSpec, width: number, signal?: AbortSignal): Promise<PanelData> {
  const datasource = await getDataSourceSrv().get({ uid: spec.datasource.uid });
  const runner = createQueryRunner();
  return new Promise<PanelData>((resolve, reject) => {
    let settled = false;
    const finish = (act: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      // Not synchronously: the first value can arrive while subscribing.
      setTimeout(() => {
        sub.unsubscribe();
        runner.destroy();
      }, 0);
      act();
    };
    const onAbort = () => finish(() => reject(new DOMException('Aborted', 'AbortError')));
    const timer = setTimeout(() => finish(() => reject(new Error('The query took too long.'))), TIMEOUT_MS);
    const sub = runner.get().subscribe({
      next: (data) => {
        if (data.state === LoadingState.Error || data.errors?.length) {
          const e = data.errors?.[0] ?? data.error;
          finish(() => reject(new Error(e?.data?.message ?? e?.message ?? 'The query failed.')));
        } else if (data.state === LoadingState.Done) {
          finish(() => resolve(data));
        }
      },
      error: (e) => finish(() => reject(e)),
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    runner.run({
      datasource,
      queries: spec.queries as unknown as DataQuery[],
      timezone: config.bootData.user.timezone || 'browser',
      timeRange: toTimeRange(spec.from, spec.to),
      maxDataPoints: Math.max(100, Math.round(width)),
      minInterval: undefined,
      app: 'explore',
    });
  });
}

/** What the model learns about the chart it showed: the series and their numbers. */
export function summarize(frames: DataFrame[], unit?: string): string {
  const lines: string[] = [];
  let series = 0;
  for (const frame of frames) {
    for (const field of frame.fields) {
      if (field.type !== FieldType.number) {
        continue;
      }
      series++;
      if (series > MAX_SERIES_IN_SUMMARY) {
        continue;
      }
      const values = Array.from(field.values).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
      const show = (n: number) => {
        const d = getDisplayProcessor({ field: { ...field, config: { ...field.config, unit } }, theme: config.theme2 })(
          n
        );
        return `${d.prefix ?? ''}${d.text}${d.suffix ?? ''}`;
      };
      const name = getFieldDisplayName(field, frame, frames);
      lines.push(
        values.length
          ? `- ${name}: last ${show(values[values.length - 1])}, min ${show(Math.min(...values.slice(0, 100000)))}, max ${show(Math.max(...values.slice(0, 100000)))}, ${values.length} points`
          : `- ${name}: no values`
      );
    }
  }
  if (series > MAX_SERIES_IN_SUMMARY) {
    lines.push(`- …and ${series - MAX_SERIES_IN_SUMMARY} more series`);
  }
  return lines.join('\n');
}

export function chartTool(typeOf: (uid: string) => string | undefined): ClientTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: CHART_TOOL,
        description:
          'Show the user a live Grafana chart inside your answer. Use it whenever a picture says more than numbers: trends, comparisons, anomalies, or when the user asks to see or plot something. It runs the queries through the data source and returns a short summary of the series. The chart appears where you call it, so do not repeat its numbers in a table or draw charts as text; say what stands out. It is not saved anywhere; to build something lasting, use create_dashboard.',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: "Short title, in the user's language." },
            type: {
              type: 'string',
              enum: [...CHART_TYPES],
              description:
                'timeseries (default) for values over time; bargauge or barchart to compare; stat or gauge for one number; piechart for shares; table for rows.',
            },
            datasourceUid: { type: 'string' },
            queries: {
              type: 'array',
              description:
                'Queries as in a panel of this data source, e.g. [{"expr": "rate(http_requests_total[5m])", "legendFormat": "{{handler}}"}] for Prometheus or [{"rawSql": "SELECT $__timeGroup(t, \'5m\') AS time, avg(v) AS value FROM x WHERE $__timeFilter(t) GROUP BY 1 ORDER BY 1", "format": "time_series"}] for SQL ("format": "table" for rows).',
              items: { type: 'object' },
            },
            from: { type: 'string', description: 'Start, e.g. "now-6h" or an ISO time. Default "now-1h".' },
            to: { type: 'string', description: 'End. Default "now".' },
            unit: { type: 'string', description: 'Grafana unit id, e.g. "bytes", "percent", "s", "celsius", "reqps".' },
            decimals: { type: 'number' },
            stacked: { type: 'boolean', description: 'Stack the series (timeseries only).' },
          },
          required: ['title', 'datasourceUid', 'queries'],
        },
      },
    },
    run: async (args, signal): Promise<ToolResult> => {
      const spec = chartFromArgs(args, typeOf);
      if (typeof spec === 'string') {
        return { text: spec, isError: true };
      }
      try {
        const data = await runChart(spec, 600, signal);
        const summary = summarize(data.series, spec.unit);
        const rows = data.series.reduce((n, f) => n + f.length, 0);
        if (!rows) {
          return {
            text: 'The queries returned no data for this time range, so no chart was shown. Check the query, the time range and the names used.',
            isError: true,
          };
        }
        return { text: `The user sees the chart "${spec.title}".\n${summary}`, isError: false, chart: spec };
      } catch (e) {
        if (signal.aborted) {
          throw e;
        }
        return { text: `The query failed: ${e instanceof Error ? e.message : String(e)}`, isError: true };
      }
    },
  };
}

/** The chart's queries and time range in Explore. */
export function exploreUrl(spec: ChartSpec): string {
  const pane = {
    datasource: spec.datasource.uid,
    queries: spec.queries,
    range: { from: String(spec.from), to: String(spec.to) },
  };
  return `/explore?schemaVersion=1&orgId=${config.bootData.user.orgId}&panes=${encodeURIComponent(JSON.stringify({ a: pane }))}`;
}
