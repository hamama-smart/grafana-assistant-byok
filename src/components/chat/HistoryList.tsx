import React, { useMemo, useState } from 'react';
import { css, cx } from '@emotion/css';
import { GrafanaTheme2, dateTimeFormatTimeAgo } from '@grafana/data';
import { Button, Icon, IconButton, Input, Spinner, useStyles2 } from '@grafana/ui';
import { Conversation, matches } from '../../assistant/storage';

const when = (at: number) => (Date.now() - at < 60000 ? 'Just now' : dateTimeFormatTimeAgo(at));

interface Props {
  conversations: Conversation[];
  currentId: string;
  /** The conversation being answered right now. */
  runningId: string | null;
  onSelect: (id: string) => void;
  onRename: (id: string, title: string) => void;
  /** Deletes and returns what undoes it. */
  onDelete: (id: string) => (() => void) | undefined;
}

const DAY = 24 * 3600 * 1000;
/** The search field only gets in the way of a short list. */
const SEARCH_FROM = 5;

function groupLabel(ts: number): string {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  if (ts >= start.getTime()) {
    return 'Today';
  }
  if (ts >= start.getTime() - DAY) {
    return 'Yesterday';
  }
  if (ts >= start.getTime() - 6 * DAY) {
    return 'Previous 7 days';
  }
  return 'Older';
}

export function HistoryList({ conversations, currentId, runningId, onSelect, onRename, onDelete }: Props) {
  const styles = useStyles2(getStyles);
  const [query, setQuery] = useState('');
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
  const [undo, setUndo] = useState<{ title: string; restore: () => void } | null>(null);
  const found = useMemo(() => conversations.filter((c) => matches(c, query)), [conversations, query]);

  const finishRename = () => {
    if (renaming) {
      onRename(renaming.id, renaming.title);
      setRenaming(null);
    }
  };

  return (
    <div className={styles.list}>
      {conversations.length >= SEARCH_FROM && (
        <Input
          className={styles.search}
          prefix={<Icon name="search" />}
          placeholder="Search conversations"
          aria-label="Search conversations"
          value={query}
          onChange={(e) => setQuery(e.currentTarget.value)}
          suffix={query && <IconButton name="times" size="sm" tooltip="Clear" onClick={() => setQuery('')} />}
        />
      )}
      {undo && (
        <div className={styles.undo} role="status">
          <span dir="auto">Deleted “{undo.title}”</span>
          <Button
            size="sm"
            variant="secondary"
            fill="text"
            onClick={() => {
              undo.restore();
              setUndo(null);
            }}
          >
            Undo
          </Button>
          <IconButton name="times" size="sm" tooltip="Dismiss" onClick={() => setUndo(null)} />
        </div>
      )}
      {found.length === 0 && (
        <div className={styles.empty}>{query ? 'Nothing found.' : 'Your conversations will appear here.'}</div>
      )}
      {found.map((c, i) => {
        const group = groupLabel(c.updatedAt);
        const title = c.title || 'Untitled';
        const running = c.id === runningId;
        return (
          <React.Fragment key={c.id}>
            {(i === 0 || group !== groupLabel(found[i - 1].updatedAt)) && <div className={styles.group}>{group}</div>}
            <div className={cx(styles.item, c.id === currentId && styles.active)}>
              {renaming?.id === c.id ? (
                <Input
                  autoFocus
                  aria-label="Conversation name"
                  value={renaming.title}
                  onChange={(e) => setRenaming({ id: c.id, title: e.currentTarget.value })}
                  onFocus={(e) => e.currentTarget.select()}
                  onBlur={finishRename}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      finishRename();
                    } else if (e.key === 'Escape') {
                      e.stopPropagation();
                      setRenaming(null);
                    }
                  }}
                />
              ) : (
                <>
                  <button
                    type="button"
                    className={styles.title}
                    onClick={() => onSelect(c.id)}
                    title={title}
                    aria-current={c.id === currentId || undefined}
                  >
                    <span dir="auto" className={styles.titleText}>
                      {title}
                    </span>
                    <span className={styles.time}>{running ? 'Answering…' : when(c.updatedAt)}</span>
                  </button>
                  {running ? (
                    <Spinner inline size="sm" className={styles.running} />
                  ) : (
                    <span className={cx(styles.rowActions, 'row-actions')}>
                      <IconButton
                        name="pen"
                        size="sm"
                        tooltip="Rename"
                        aria-label={`Rename ${title}`}
                        onClick={() => setRenaming({ id: c.id, title: c.title })}
                      />
                      <IconButton
                        name="trash-alt"
                        size="sm"
                        tooltip="Delete"
                        aria-label={`Delete ${title}`}
                        onClick={() => {
                          const restore = onDelete(c.id);
                          setUndo(restore ? { title, restore } : null);
                        }}
                      />
                    </span>
                  )}
                </>
              )}
            </div>
          </React.Fragment>
        );
      })}
      {conversations.length > 0 && !query && <div className={styles.note}>Kept in this browser only.</div>}
    </div>
  );
}

const getStyles = (theme: GrafanaTheme2) => ({
  list: css({ display: 'flex', flexDirection: 'column', gap: 2 }),
  search: css({ marginBottom: theme.spacing(0.5) }),
  undo: css({
    display: 'flex',
    alignItems: 'center',
    gap: theme.spacing(0.5),
    padding: theme.spacing(0.5, 1),
    borderRadius: theme.shape.radius.default,
    background: theme.colors.background.secondary,
    fontSize: theme.typography.bodySmall.fontSize,
    '& > span': { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  }),
  empty: css({ color: theme.colors.text.secondary, padding: theme.spacing(1) }),
  note: css({
    color: theme.colors.text.secondary,
    fontSize: theme.typography.bodySmall.fontSize,
    padding: theme.spacing(1.5, 1, 1),
  }),
  group: css({
    fontSize: theme.typography.bodySmall.fontSize,
    color: theme.colors.text.secondary,
    padding: theme.spacing(1, 1, 0.5),
  }),
  item: css({
    display: 'flex',
    alignItems: 'center',
    borderRadius: theme.shape.radius.default,
    '&:hover': { background: theme.colors.action.hover },
    '& .row-actions': { opacity: 0 },
    '&:hover .row-actions, &:focus-within .row-actions': { opacity: 1 },
    '@media (hover: none)': { '& .row-actions': { opacity: 1 } },
  }),
  active: css({ background: theme.colors.action.selected, '&:hover': { background: theme.colors.action.selected } }),
  title: css({
    flex: 1,
    minWidth: 0,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 2,
    padding: theme.spacing(0.75, 1),
    background: 'none',
    border: 'none',
    color: theme.colors.text.primary,
    textAlign: 'start',
    cursor: 'pointer',
  }),
  titleText: css({ width: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  time: css({ fontSize: theme.typography.bodySmall.fontSize, color: theme.colors.text.secondary }),
  rowActions: css({ display: 'inline-flex', gap: theme.spacing(0.5), marginInlineEnd: theme.spacing(1) }),
  running: css({ marginInlineEnd: theme.spacing(1) }),
});
