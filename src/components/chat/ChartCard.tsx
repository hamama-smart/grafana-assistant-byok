import React, { useEffect, useMemo, useRef, useState } from 'react';
import { css } from '@emotion/css';
import { FieldConfigSource, GrafanaTheme2, LoadingState, PanelData, dateTimeFormat } from '@grafana/data';
import { PanelRenderer, config } from '@grafana/runtime';
import { Button, ErrorBoundary, IconButton, Spinner, useStyles2 } from '@grafana/ui';
import { ChartSpec, exploreUrl, runChart, toTimeRange } from '../../assistant/chart';
import { goTo } from '../../assistant/clientTools';

const HEIGHTS: Partial<Record<ChartSpec['type'], number>> = { stat: 120, gauge: 180, bargauge: 200 };

function panelOptions(spec: ChartSpec): object {
  const calcs = { values: false, calcs: ['lastNotNull'], fields: '' };
  switch (spec.type) {
    case 'timeseries':
      return {
        legend: { displayMode: 'list', placement: 'bottom', showLegend: true, calcs: [] },
        tooltip: { mode: 'multi', sort: 'desc' },
      };
    case 'bargauge':
      return { reduceOptions: calcs, orientation: 'horizontal', displayMode: 'gradient' };
    case 'stat':
      return { reduceOptions: calcs, graphMode: 'area', colorMode: 'value' };
    case 'gauge':
    case 'piechart':
      return { reduceOptions: calcs, legend: { displayMode: 'list', placement: 'bottom', showLegend: true } };
    default:
      return {};
  }
}

function fieldConfig(spec: ChartSpec): FieldConfigSource {
  return {
    defaults: {
      unit: spec.unit,
      decimals: spec.decimals,
      color: { mode: spec.type === 'stat' || spec.type === 'gauge' ? 'thresholds' : 'palette-classic' },
      // Grafana's own default turns everything above 80 red, whatever the unit.
      thresholds: { mode: 'absolute' as never, steps: [{ value: -Infinity, color: 'blue' }] },
      custom:
        spec.type === 'timeseries'
          ? {
              fillOpacity: spec.stacked ? 40 : 10,
              lineWidth: 1.5,
              showPoints: 'auto',
              spanNulls: true,
              ...(spec.stacked ? { stacking: { mode: 'normal', group: 'A' } } : {}),
            }
          : {},
    },
    overrides: [],
  };
}

/** A live chart in an answer (show_chart). */
export function ChartCard({ spec }: { spec: ChartSpec }) {
  const styles = useStyles2(getStyles);
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [data, setData] = useState<PanelData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const height = HEIGHTS[spec.type] ?? 240;

  useEffect(() => {
    const el = ref.current;
    if (!el) {
      return;
    }
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    runChart(spec, 600, controller.signal)
      .then(setData)
      .catch((e) => !controller.signal.aborted && setError(e instanceof Error ? e.message : String(e)));
    return () => controller.abort();
  }, [spec, attempt]);

  const options = useMemo(() => panelOptions(spec), [spec]);
  const fields = useMemo(() => fieldConfig(spec), [spec]);
  const panelData = useMemo<PanelData | undefined>(
    () => (data && { ...data, state: LoadingState.Done, timeRange: toTimeRange(spec.from, spec.to) }) || undefined,
    [data, spec]
  );
  const timeZone = config.bootData.user.timezone || 'browser';
  const range = `${dateTimeFormat(spec.from, { timeZone, format: 'MMM D, HH:mm' })} – ${dateTimeFormat(spec.to, { timeZone, format: 'MMM D, HH:mm' })}`;

  return (
    <figure className={styles.card} data-testid="assistant-chart">
      <figcaption className={styles.header}>
        <span className={styles.title} dir="auto">
          {spec.title}
        </span>
        <span className={styles.range}>{range}</span>
        <IconButton name="compass" size="sm" tooltip="Open in Explore" onClick={() => goTo(exploreUrl(spec))} />
      </figcaption>
      <div ref={ref} className={styles.body} style={{ height }}>
        {error ? (
          <div className={styles.center}>
            <span>{error}</span>
            <Button
              size="sm"
              variant="secondary"
              icon="sync"
              onClick={() => {
                setError(null);
                setAttempt(attempt + 1);
              }}
            >
              Try again
            </Button>
          </div>
        ) : !panelData || !width ? (
          <div className={styles.center}>
            <Spinner />
          </div>
        ) : (
          <ErrorBoundary>
            {({ error: failed }) =>
              failed ? (
                <div className={styles.center}>This chart could not be shown.</div>
              ) : (
                <PanelRenderer
                  title={spec.title}
                  pluginId={spec.type}
                  width={width}
                  height={height}
                  data={panelData}
                  options={options}
                  fieldConfig={fields as never}
                  timeZone={timeZone}
                />
              )
            }
          </ErrorBoundary>
        )}
      </div>
    </figure>
  );
}

const getStyles = (theme: GrafanaTheme2) => ({
  card: css({
    margin: theme.spacing(0.5, 0),
    border: `1px solid ${theme.colors.border.weak}`,
    borderRadius: theme.shape.radius.default,
    background: theme.colors.background.canvas,
    overflow: 'hidden',
  }),
  // On a phone the time range moves below the title.
  header: css({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: theme.spacing(0, 1),
    padding: theme.spacing(1, 1.5, 0.5),
    position: 'relative',
    paddingInlineEnd: theme.spacing(5),
    '& > button': { position: 'absolute', insetInlineEnd: theme.spacing(1), top: theme.spacing(1) },
  }),
  title: css({
    flex: '1 1 auto',
    maxWidth: '100%',
    fontWeight: theme.typography.fontWeightMedium,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  }),
  range: css({
    fontSize: theme.typography.bodySmall.fontSize,
    color: theme.colors.text.secondary,
    whiteSpace: 'nowrap',
  }),
  body: css({ position: 'relative', margin: theme.spacing(0, 1, 1) }),
  center: css({
    height: '100%',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: theme.spacing(1),
    textAlign: 'center',
    color: theme.colors.text.secondary,
    fontSize: theme.typography.bodySmall.fontSize,
  }),
});
