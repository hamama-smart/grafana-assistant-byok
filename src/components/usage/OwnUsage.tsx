import React, { useCallback, useEffect, useState } from 'react';
import { css, cx } from '@emotion/css';
import { GrafanaTheme2 } from '@grafana/data';
import { Button, Icon, Text, useStyles2 } from '@grafana/ui';
import { formatTokens } from '../../assistant/budget';
import { OwnUsage, fetchOwnUsage, formatAmount, percentUsed, resetDay } from '../../assistant/usage';
import { NEAR_LIMIT, UsageBar } from './UsageBar';

/** The user's usage this month, read again after every answer. */
export function useOwnUsage(busy: boolean): { usage: OwnUsage | null; reload: () => void } {
  const [usage, setUsage] = useState<OwnUsage | null>(null);
  const [reloads, setReloads] = useState(0);
  const reload = useCallback(() => setReloads((n) => n + 1), []);
  useEffect(() => {
    if (busy) {
      return undefined;
    }
    let cancelled = false;
    // The backend counts an answer just after its last word.
    const timer = setTimeout(
      () =>
        fetchOwnUsage()
          .then((u) => !cancelled && setUsage(u))
          .catch(() => {
            // Only shown for information: the backend enforces the limit.
          }),
      reloads || !usage ? 0 : 500
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `usage` is what this sets
  }, [busy, reloads]);
  return { usage, reload };
}

export function limitReached(u: OwnUsage | null): boolean {
  return Boolean(u && u.limit !== null && u.used >= u.limit);
}

/** Above the message box: the limit is near, or reached. */
export function UsageNotice({ usage, onCheck }: { usage: OwnUsage | null; onCheck: () => void }) {
  const styles = useStyles2(getStyles);
  if (!usage || usage.limit === null) {
    return null;
  }
  const { limit, used, unit, resetsAt } = usage;
  const reached = limitReached(usage);
  const percent = percentUsed(used, limit);
  if (!reached && percent < NEAR_LIMIT) {
    return null;
  }
  const text =
    limit === 0
      ? 'Your Grafana admin hasn’t given you access to the assistant.'
      : reached
        ? `You’ve reached your monthly limit (${formatAmount(limit, unit)}). It starts over on ${resetDay(resetsAt)}; a Grafana admin can raise it.`
        : `You’ve used ${percent}% of your monthly limit (${formatAmount(limit, unit)}). It starts over on ${resetDay(resetsAt)}.`;
  return (
    <div className={cx(styles.notice, reached && styles.reached)} role="status">
      <Icon name={reached ? 'exclamation-circle' : 'info-circle'} />
      <span>{text}</span>
      {reached && (
        <Button size="sm" variant="secondary" fill="text" onClick={onCheck}>
          Check again
        </Button>
      )}
    </div>
  );
}

/** In the settings: what the user used this month. */
export function UsageSummary({ usage }: { usage: OwnUsage }) {
  const { limit, used, unit, resetsAt, usage: total } = usage;
  const other =
    unit === 'usd' ? `${formatTokens(total.tokens)} tokens` : total.cost > 0 && formatAmount(total.cost, 'usd');
  return (
    <>
      <Text>
        {limit
          ? `${unit === 'usd' ? formatAmount(used, unit) : formatTokens(used)} of ${formatAmount(limit, unit)}`
          : formatAmount(used, unit)}
        {other && ` · ${other}`}
      </Text>
      {limit ? <UsageBar used={used} limit={limit} label="Monthly limit used" /> : null}
      <Text color="secondary" variant="bodySmall">
        {limit === 0
          ? 'Your Grafana admin hasn’t given you access to the assistant.'
          : limit === null
            ? 'You have no monthly limit.'
            : `Your limit starts over on ${resetDay(resetsAt)}.`}
      </Text>
    </>
  );
}

const getStyles = (theme: GrafanaTheme2) => ({
  notice: css({
    display: 'flex',
    alignItems: 'center',
    gap: theme.spacing(1),
    marginBottom: theme.spacing(1),
    padding: theme.spacing(0.75, 1),
    borderRadius: theme.shape.radius.default,
    fontSize: theme.typography.bodySmall.fontSize,
    color: theme.colors.warning.text,
    background: theme.colors.warning.transparent,
    '& > span': { flex: 1, minWidth: 0 },
    '& > svg, & > div': { flexShrink: 0 },
  }),
  reached: css({ color: theme.colors.error.text, background: theme.colors.error.transparent }),
});
