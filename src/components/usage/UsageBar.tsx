import React from 'react';
import { css } from '@emotion/css';
import { GrafanaTheme2 } from '@grafana/data';
import { useStyles2 } from '@grafana/ui';
import { percentUsed } from '../../assistant/usage';

/** Share of the limit from which it's worth a warning. */
export const NEAR_LIMIT = 80;

/** How much of a monthly limit is used. */
export function UsageBar({ used, limit, label }: { used: number; limit: number; label: string }) {
  const percent = percentUsed(used, limit);
  const styles = useStyles2(getStyles, percent);
  return (
    <div
      className={styles.bar}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
    >
      <span style={{ width: `${percent}%` }} />
    </div>
  );
}

const getStyles = (theme: GrafanaTheme2, percent: number) => ({
  bar: css({
    height: 6,
    borderRadius: 3,
    overflow: 'hidden',
    background: theme.colors.action.disabledBackground,
    '& > span': {
      display: 'block',
      height: '100%',
      borderRadius: 3,
      background:
        percent >= 100
          ? theme.colors.error.main
          : percent >= NEAR_LIMIT
            ? theme.colors.warning.main
            : theme.colors.primary.main,
    },
  }),
});
