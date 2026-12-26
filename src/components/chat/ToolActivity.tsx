import React, { useState } from 'react';
import { css, cx } from '@emotion/css';
import { GrafanaTheme2 } from '@grafana/data';
import { Icon, Modal, Spinner, useStyles2 } from '@grafana/ui';
import type { Step } from '../../assistant/agent';
import { parseArguments } from '../../assistant/stream';

type ToolStep = Extract<Step, { kind: 'tool' }>;

/** One row of an activity block: a tool call, or the model's thinking before it. */
export type ActivityItem = ToolStep | { kind: 'thinking'; text: string; durationMs?: number; live: boolean };

/** Finished activity with more rows than this starts collapsed to one summary line. */
const COLLAPSE_OVER = 3;

const LABELS: Record<string, string> = {
  show_chart: 'Showed a chart',
  navigate_to: 'Opened a page',
  load_skill: 'Read instructions',
  call_plugin_function: 'Ran a plugin function',
  preview_dashboard: 'Opened a preview',
  search_dashboards: 'Searched dashboards',
  search_folders: 'Searched folders',
  get_dashboard_by_uid: 'Read dashboard',
  get_dashboard_summary: 'Read dashboard summary',
  get_dashboard_property: 'Read dashboard details',
  get_dashboard_panel_queries: 'Read panel queries',
  update_dashboard: 'Updated dashboard',
  create_folder: 'Created folder',
  list_datasources: 'Listed data sources',
  get_datasource: 'Read data source',
  list_sql_databases: 'Listed databases',
  list_sql_tables: 'Listed tables',
  describe_sql_table: 'Described table',
  query_sql: 'Ran SQL query',
  look_at_dashboard: 'Looked at the screen',
  get_current: 'Read what is open',
  open_dashboard: 'Opened dashboard',
  create_dashboard: 'Created dashboard (unsaved)',
  edit_dashboard: 'Edited dashboard (unsaved)',
  open_alert_rule: 'Opened alert rule',
  create_alert_rule: 'Created alert rule (unsaved)',
  edit_alert_rule: 'Edited alert rule (unsaved)',
  open_contact_point: 'Opened contact point',
  create_contact_point: 'Created contact point (unsaved)',
  edit_contact_point: 'Edited contact point (unsaved)',
  open_silence: 'Opened silence',
  create_silence: 'Created silence (unsaved)',
  edit_silence: 'Edited silence (unsaved)',
  open_explore: 'Opened Explore',
  open_notification_policies: 'Opened notification policies',
  compact_conversation: 'Summarized earlier messages to save context',
  alerting_rules_read: 'Read alert rules',
  alerting_rules_write: 'Changed alert rules',
  list_alert_groups: 'Read alert groups',
  get_annotations: 'Read annotations',
  create_annotation: 'Added annotation',
  generate_deeplink: 'Created link',
  search_docs: 'Searched Grafana docs',
  query_prometheus: 'Queried Prometheus',
  query_prometheus_histogram: 'Queried a Prometheus histogram',
  list_prometheus_metric_names: 'Listed metrics',
  list_prometheus_metric_metadata: 'Read metric metadata',
  list_prometheus_label_names: 'Listed labels',
  list_prometheus_label_values: 'Listed label values',
  query_loki_logs: 'Queried Loki logs',
  query_loki_stats: 'Read Loki stats',
  query_loki_patterns: 'Read log patterns',
  list_loki_label_names: 'Listed log labels',
  list_loki_label_values: 'Listed log label values',
  analyze_loki_labels: 'Analyzed log labels',
  search_tempo_traces: 'Searched traces',
  get_tempo_trace: 'Read trace',
  query_tempo_metrics: 'Queried trace metrics',
  query_elasticsearch: 'Queried Elasticsearch',
  query_cloudwatch: 'Queried CloudWatch',
  query_cloudwatch_logs: 'Queried CloudWatch logs',
  query_pyroscope: 'Queried profiles',
  check_datasources_health: 'Checked data source health',
  list_dashboard_versions: 'Listed dashboard versions',
  get_panel_image: 'Rendered panel',
  get_query_examples: 'Read query examples',
  alerting_silences_read: 'Read silences',
  alerting_manage_routing: 'Read notification routing',
  list_teams: 'Listed teams',
  list_users_by_org: 'Listed users',
  user_info: 'Read user info',
  get_doc: 'Read Grafana docs',
};

/** Past tense → [while it runs, base form for "Couldn’t …"]. */
const VERBS: Record<string, [string, string]> = {
  Searched: ['Searching', 'search'],
  Read: ['Reading', 'read'],
  Updated: ['Updating', 'update'],
  Created: ['Creating', 'create'],
  Listed: ['Listing', 'list'],
  Described: ['Describing', 'describe'],
  Ran: ['Running', 'run'],
  Looked: ['Looking', 'look'],
  Opened: ['Opening', 'open'],
  Edited: ['Editing', 'edit'],
  Summarized: ['Summarizing', 'summarize'],
  Changed: ['Changing', 'change'],
  Added: ['Adding', 'add'],
  Queried: ['Querying', 'query'],
  Analyzed: ['Analyzing', 'analyze'],
  Checked: ['Checking', 'check'],
  Rendered: ['Rendering', 'render'],
  Showed: ['Showing', 'show'],
};

/** What a tool call did, is doing, or couldn't do. */
export function toolLabel(name: string, status: ToolStep['status']): string {
  const words = name.replace(/_/g, ' ');
  const done = LABELS[name];
  if (!done) {
    const plain = words.charAt(0).toUpperCase() + words.slice(1);
    return status === 'error' ? `${plain}: failed` : plain;
  }
  if (status === 'done') {
    return done;
  }
  const [verb, ...rest] = done.replace(' (unsaved)', '').split(' ');
  const [doing, base] = VERBS[verb] ?? [verb, verb.toLowerCase()];
  return status === 'running' ? `${[doing, ...rest].join(' ')}…` : `Couldn’t ${[base, ...rest].join(' ')}`;
}

/** The first line of an error, without the technical prefix. */
function errorLine(step: ToolStep): string {
  return (step.result ?? '')
    .split('\n')[0]
    .replace(/^(Tool call failed|ERROR|Error):\s*/i, '')
    .slice(0, 200);
}

/** A short hint of what the call was about (query, table, search term). */
function detail(step: ToolStep): string {
  const args = parseArguments(step.args);
  const v =
    args.expr ??
    args.logql ??
    args.queryString ??
    args.query ??
    args.table ??
    args.title ??
    args.metric ??
    args.labelName ??
    args.jsonPath ??
    args.uid ??
    args.datasourceUid ??
    args.name ??
    args.panel;
  if (typeof v !== 'string' || !v) {
    return '';
  }
  return v.replace(/\s+/g, ' ').trim();
}

function pretty(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function ToolRow({ step }: { step: ToolStep }) {
  const styles = useStyles2(getStyles);
  const [open, setOpen] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const hint = detail(step);
  const error = step.status === 'error' ? errorLine(step) : '';
  return (
    <div className={styles.row}>
      <button type="button" className={styles.header} onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className={styles.status}>
          {step.status === 'running' ? (
            <Spinner inline size="sm" />
          ) : step.status === 'error' ? (
            <Icon name="exclamation-triangle" className={styles.error} size="sm" />
          ) : (
            <Icon name="check" className={styles.done} size="sm" />
          )}
        </span>
        <span className={styles.label}>{toolLabel(step.name, step.status)}</span>
        {hint && (
          <span className={styles.hint} dir="auto">
            {hint}
          </span>
        )}
        <Icon name={open ? 'angle-up' : 'angle-down'} size="sm" className={styles.chevron} />
      </button>
      {error && !open && (
        <div className={styles.errorLine} dir="auto">
          {error}
        </div>
      )}
      {step.image && (
        <button type="button" className={styles.shotLink} title="Enlarge" onClick={() => setZoomed(true)}>
          <img className={styles.shot} src={step.image} alt="Screenshot the assistant looked at" />
        </button>
      )}
      {zoomed && (
        <Modal title="What the assistant looked at" isOpen onDismiss={() => setZoomed(false)}>
          <img className={styles.zoomed} src={step.image} alt="Screenshot the assistant looked at" />
        </Modal>
      )}
      {open && (
        <div className={styles.details}>
          <div className={styles.caption}>{step.name}</div>
          <pre className={styles.pre}>{pretty(step.args || '{}')}</pre>
          {step.result !== undefined && (
            <>
              <div className={styles.caption}>Result</div>
              <pre className={cx(styles.pre, step.status === 'error' && styles.preError)}>{pretty(step.result)}</pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function ThinkingRow({ item }: { item: Extract<ActivityItem, { kind: 'thinking' }> }) {
  const styles = useStyles2(getStyles);
  const [open, setOpen] = useState(false);
  const seconds = item.durationMs ? Math.max(1, Math.round(item.durationMs / 1000)) : undefined;
  return (
    <div className={styles.row}>
      <button type="button" className={styles.header} onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className={styles.status}>
          <Icon name="brain" size="sm" />
        </span>
        <span className={cx(styles.thinkingLabel, item.live && styles.live)}>
          {item.live ? 'Thinking…' : seconds ? `Thought for ${seconds}s` : 'Thought'}
        </span>
        <Icon name={open ? 'angle-up' : 'angle-down'} size="sm" className={styles.chevron} />
      </button>
      {open && (
        <div className={styles.details}>
          <div className={styles.thinkingText} dir="auto">
            {item.text}
          </div>
        </div>
      )}
    </div>
  );
}

/** "Read alert rules, Queried Prometheus and 3 more" */
function summary(tools: ToolStep[]): string {
  const names = Array.from(new Set(tools.map((t) => toolLabel(t.name, 'done'))));
  if (names.length <= 2) {
    return names.join(', ');
  }
  return `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`;
}

/** Rows shown under the summary while a long activity is still going on. */
const LIVE_ROWS = 2;

/**
 * The work between two pieces of answer text: thinking and tool calls, in one
 * block. Long activity collapses to one line; while it's still going on, the
 * latest rows show below it. `live`: this is what is happening now.
 */
export const ToolActivity = React.memo(function ToolActivity({
  items,
  live,
}: {
  items: ActivityItem[];
  live: boolean;
}) {
  const styles = useStyles2(getStyles);
  const [expanded, setExpanded] = useState(false);
  const tools = items.filter((i): i is ToolStep => i.kind === 'tool');
  const collapsible = items.length > COLLAPSE_OVER && tools.length > 0;
  const failed = tools.filter((t) => t.status === 'error').length;
  const thoughtMs = items.reduce((n, i) => n + (i.kind === 'thinking' ? (i.durationMs ?? 0) : 0), 0);
  const from = !collapsible || expanded ? 0 : live ? items.length - LIVE_ROWS : items.length;
  return (
    <div className={styles.block}>
      {collapsible && (
        <div className={styles.row}>
          <button
            type="button"
            className={cx(styles.header, styles.summary)}
            onClick={() => setExpanded(!expanded)}
            aria-expanded={expanded}
          >
            <span className={styles.status}>
              {live ? <Spinner inline size="sm" /> : <Icon name="check" className={styles.done} size="sm" />}
            </span>
            <span className={styles.label}>
              {live ? 'Working · ' : ''}
              {tools.length} {tools.length === 1 ? 'step' : 'steps'}
              {!live && thoughtMs >= 1000 ? ` · thought for ${Math.round(thoughtMs / 1000)}s` : ''}
              {failed ? ` · ${failed} failed` : ''}
            </span>
            <span className={styles.hint}>{live ? '' : summary(tools)}</span>
            <Icon name={expanded ? 'angle-up' : 'angle-down'} size="sm" className={styles.chevron} />
          </button>
        </div>
      )}
      {items.map((item, i) =>
        i < from ? null : item.kind === 'tool' ? (
          <ToolRow key={item.id || i} step={item} />
        ) : (
          <ThinkingRow key={`t${i}`} item={item} />
        )
      )}
    </div>
  );
});

const getStyles = (theme: GrafanaTheme2) => ({
  block: css({
    border: `1px solid ${theme.colors.border.weak}`,
    borderRadius: theme.shape.radius.default,
    background: theme.colors.background.secondary,
    overflow: 'hidden',
  }),
  row: css({ '& + &': { borderTop: `1px solid ${theme.colors.border.weak}` } }),
  header: css({
    display: 'flex',
    alignItems: 'center',
    gap: theme.spacing(1),
    width: '100%',
    padding: theme.spacing(0.5, 1),
    background: 'none',
    border: 'none',
    color: theme.colors.text.secondary,
    fontSize: theme.typography.bodySmall.fontSize,
    textAlign: 'start',
    cursor: 'pointer',
    '&:hover': { background: theme.colors.action.hover, color: theme.colors.text.primary },
    '@media (pointer: coarse)': { minHeight: 40 },
  }),
  status: css({ display: 'flex', width: 16, justifyContent: 'center', flexShrink: 0 }),
  done: css({ color: theme.colors.success.text }),
  error: css({ color: theme.colors.warning.text }),
  label: css({ color: theme.colors.text.primary, flexShrink: 0 }),
  summary: css({ padding: theme.spacing(0.75, 1) }),
  thinkingLabel: css({ flexShrink: 0 }),
  live: css({ color: theme.colors.text.primary, fontStyle: 'italic' }),
  thinkingText: css({
    whiteSpace: 'pre-wrap',
    maxHeight: 240,
    overflowY: 'auto',
    fontSize: theme.typography.bodySmall.fontSize,
    color: theme.colors.text.secondary,
  }),
  shotLink: css({
    display: 'block',
    padding: theme.spacing(0, 1, 1, 4),
    background: 'none',
    border: 'none',
    cursor: 'zoom-in',
  }),
  zoomed: css({ display: 'block', maxWidth: '100%', maxHeight: '75vh', margin: '0 auto' }),
  errorLine: css({
    padding: theme.spacing(0, 1, 0.75, 4),
    fontSize: theme.typography.bodySmall.fontSize,
    color: theme.colors.warning.text,
    overflowWrap: 'anywhere',
  }),
  shot: css({
    display: 'block',
    maxWidth: '100%',
    maxHeight: 240,
    objectFit: 'contain',
    objectPosition: 'left top',
    borderRadius: theme.shape.radius.default,
    border: `1px solid ${theme.colors.border.weak}`,
  }),
  hint: css({
    flex: 1,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontFamily: theme.typography.fontFamilyMonospace,
    opacity: 0.85,
  }),
  chevron: css({ marginInlineStart: 'auto', flexShrink: 0 }),
  details: css({ padding: theme.spacing(0.5, 1, 1, 4) }),
  caption: css({
    fontSize: theme.typography.bodySmall.fontSize,
    color: theme.colors.text.secondary,
    margin: theme.spacing(0.5, 0, 0.25),
  }),
  pre: css({
    margin: 0,
    maxHeight: 220,
    overflow: 'auto',
    fontSize: theme.typography.bodySmall.fontSize,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    background: theme.colors.background.canvas,
    direction: 'ltr',
  }),
  preError: css({ color: theme.colors.warning.text }),
});
