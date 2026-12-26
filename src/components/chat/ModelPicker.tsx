import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { css, cx } from '@emotion/css';
import { GrafanaTheme2 } from '@grafana/data';
import { Icon, Input, useStyles2 } from '@grafana/ui';
import type { ModelOption } from '../../assistant/backendClient';
import { formatTokens } from '../../assistant/budget';

/** More rows than this don't help anyone find a model. */
const MAX_ROWS = 100;

const touch = () => window.matchMedia?.('(hover: none) and (pointer: coarse)').matches ?? false;

/** "$3 in / $15 out per M tokens"; empty when the price isn't known. */
export function priceText(m: ModelOption): string {
  if (m.promptPrice === undefined || m.completionPrice === undefined) {
    return '';
  }
  return m.promptPrice || m.completionPrice ? `$${m.promptPrice} in / $${m.completionPrice} out per M tokens` : 'Free';
}

function details(m: ModelOption): string {
  return [priceText(m), m.contextLength && `${formatTokens(m.contextLength)} context`, m.vision && 'images']
    .filter(Boolean)
    .join(' · ');
}

/** Models with every word of the search in their name or ID. */
export function searchModels(models: ModelOption[], query: string): ModelOption[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return models.filter((m) => {
    const text = `${m.label ?? ''} ${m.id}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

interface Props {
  models: ModelOption[];
  value?: string;
  defaultModel?: string;
  onChange: (id: string) => void;
  /** Reads the models beyond the recommended ones. */
  onOpen?: () => void;
  loading?: boolean;
  error?: string;
}

/** The list inside the model picker: recommended models first, then all the provider offers. */
export function ModelList({ models, value, defaultModel, onChange, onOpen, loading, error }: Props) {
  const styles = useStyles2(getStyles);
  const id = useId();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(-1);
  const listRef = useRef<HTMLDivElement>(null);
  const [onTouch] = useState(touch);
  useEffect(() => {
    onOpen?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the list opens
  }, []);

  const found = useMemo(() => {
    const all = searchModels(models, query);
    // Recommended first, whatever order they came in.
    return [...all.filter((m) => m.recommended), ...all.filter((m) => !m.recommended)];
  }, [models, query]);
  const rows = found.slice(0, MAX_ROWS);
  const recommended = rows.filter((m) => m.recommended).length;

  useEffect(() => {
    listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActive((a) => (rows.length ? (Math.max(a, step < 0 ? 0 : -1) + step + rows.length) % rows.length : -1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      // After a search, Enter takes the first match. The click also closes the picker.
      const i = active >= 0 ? active : query.trim() ? 0 : -1;
      listRef.current?.querySelectorAll<HTMLElement>('[role="option"]')[i]?.click();
    }
  };

  const group = (label: string, from: number, to: number) =>
    to > from && (
      <div role="group" aria-label={label}>
        <div className={styles.group}>{label}</div>
        {rows.slice(from, to).map((m, j) => {
          const i = from + j;
          return (
            <div
              key={m.id}
              id={`${id}-${i}`}
              role="option"
              aria-selected={m.id === value}
              data-active={i === active}
              className={cx(styles.row, i === active && styles.active)}
              title={m.id}
              onClick={() => onChange(m.id)}
              onMouseMove={() => i !== active && setActive(i)}
            >
              <Icon name="check" size="sm" className={cx(m.id !== value && styles.hidden)} />
              <div className={styles.text}>
                <div className={styles.name}>
                  {m.label || m.id}
                  {m.id === defaultModel && <span className={styles.badge}>Default</span>}
                </div>
                <div className={styles.details}>{details(m)}</div>
              </div>
            </div>
          );
        })}
      </div>
    );

  return (
    <div
      className={styles.box}
      // The dropdown closes on any click that reaches it: only let a choice through.
      onClick={(e) => !(e.target as HTMLElement).closest('[role="option"]') && e.stopPropagation()}
      onKeyDown={onKeyDown}
    >
      <Input
        prefix={<Icon name="search" />}
        value={query}
        onChange={(e) => {
          setQuery(e.currentTarget.value);
          setActive(-1);
        }}
        placeholder="Search models"
        aria-label="Search models"
        role="combobox"
        aria-expanded
        aria-controls={id}
        aria-activedescendant={active >= 0 ? `${id}-${active}` : undefined}
        // On phones the keyboard would cover the list as it opens.
        tabIndex={onTouch ? -1 : 0}
      />
      <div ref={listRef} id={id} role="listbox" aria-label="Models" className={styles.list} tabIndex={onTouch ? 0 : -1}>
        {group('Recommended', 0, recommended)}
        {group('All models', recommended, rows.length)}
        {found.length > rows.length && (
          <div className={styles.note}>{found.length - rows.length} more. Search to find them.</div>
        )}
        {loading && <div className={styles.note}>Loading the other models…</div>}
        {error && <div className={styles.note}>{error}</div>}
        {!found.length && !loading && !error && <div className={styles.note}>No model matches.</div>}
      </div>
    </div>
  );
}

const getStyles = (theme: GrafanaTheme2) => ({
  box: css({
    display: 'flex',
    flexDirection: 'column',
    gap: theme.spacing(1),
    width: 380,
    maxWidth: 'calc(100vw - 40px)',
    padding: theme.spacing(1),
    background: theme.colors.background.elevated,
    border: `1px solid ${theme.colors.border.weak}`,
    borderRadius: theme.shape.radius.default,
    boxShadow: theme.shadows.z3,
    '@media (pointer: coarse)': { input: { fontSize: 16 } },
  }),
  list: css({ overflowY: 'auto', maxHeight: 'min(360px, 45vh)', outline: 'none' }),
  group: css({
    position: 'sticky',
    top: 0,
    zIndex: 1,
    padding: theme.spacing(0.5, 1),
    background: theme.colors.background.elevated,
    color: theme.colors.text.secondary,
    fontSize: theme.typography.bodySmall.fontSize,
    fontWeight: theme.typography.fontWeightMedium,
  }),
  row: css({
    display: 'flex',
    alignItems: 'flex-start',
    gap: theme.spacing(1),
    padding: theme.spacing(0.75, 1),
    borderRadius: theme.shape.radius.default,
    cursor: 'pointer',
    // Room for the group's name, which stays on top while scrolling.
    scrollMarginTop: theme.spacing(4),
    '& > svg': { flexShrink: 0, marginTop: theme.spacing(0.5), color: theme.colors.primary.text },
  }),
  active: css({ background: theme.colors.action.hover }),
  hidden: css({ visibility: 'hidden' }),
  text: css({ minWidth: 0, flex: 1 }),
  name: css({ overflowWrap: 'anywhere' }),
  badge: css({
    marginInlineStart: theme.spacing(1),
    padding: theme.spacing(0, 0.75),
    borderRadius: theme.shape.radius.pill,
    background: theme.colors.background.secondary,
    color: theme.colors.text.secondary,
    fontSize: theme.typography.bodySmall.fontSize,
  }),
  details: css({ color: theme.colors.text.secondary, fontSize: theme.typography.bodySmall.fontSize }),
  note: css({
    padding: theme.spacing(1),
    color: theme.colors.text.secondary,
    fontSize: theme.typography.bodySmall.fontSize,
  }),
});
