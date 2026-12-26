import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { css } from '@emotion/css';
import { GrafanaTheme2 } from '@grafana/data';
import { getBackendSrv } from '@grafana/runtime';
import {
  Alert,
  Button,
  Combobox,
  ComboboxOption,
  Field,
  FieldSet,
  IconButton,
  Input,
  RadioButtonGroup,
  Text,
  useStyles2,
} from '@grafana/ui';
import { formatTokens } from '../../assistant/budget';
import {
  AllUsage,
  Limits,
  Unit,
  UserUsage,
  amountText,
  fetchAllUsage,
  formatAmount,
  parseAmount,
  parseLimits,
  resetDay,
  saveLimits,
} from '../../assistant/usage';
import { errorText } from '../errorText';
import { UsageBar } from '../usage/UsageBar';

/** What was typed for each unit, so switching units and back loses nothing. */
type Amounts = Record<Unit, string>;
type Kind = 'default' | 'custom' | 'none';

interface Row {
  uid: string;
  login: string;
  kind: Kind;
  amounts: Amounts;
}

interface Draft {
  unit: Unit;
  default: Amounts;
  /** Users with a limit of their own, and rows the admin touched. */
  rows: Row[];
}

const UNITS = [
  { label: 'US dollars', value: 'usd' as const },
  { label: 'Tokens', value: 'tokens' as const },
];
const KINDS: Array<{ label: string; value: Kind }> = [
  { label: 'Default', value: 'default' },
  { label: 'Custom', value: 'custom' },
  { label: 'No limit', value: 'none' },
];

const amounts = (unit: Unit, v: number | null): Amounts => ({
  usd: '',
  tokens: '',
  [unit]: amountText(v, unit),
});
const same = (a: { uid: string; login: string }, b: { uid: string; login: string }) =>
  a.uid && b.uid ? a.uid === b.uid : a.login === b.login;

function draftOf(l: Limits): Draft {
  return {
    unit: l.unit,
    default: amounts(l.unit, l.default),
    rows: l.users.map(({ uid, login, limit }) => ({
      uid,
      login,
      kind: limit === null ? 'none' : 'custom',
      amounts: amounts(l.unit, limit),
    })),
  };
}

/** The limits as they'd be saved; amounts that can't be read are NaN. */
function limitsOf(d: Draft): Limits {
  return {
    unit: d.unit,
    default: parseAmount(d.default[d.unit], d.unit),
    users: d.rows
      .filter((r) => r.kind !== 'default')
      .map(({ uid, login, kind, amounts }) => ({
        uid,
        login,
        // An empty custom limit is a mistake, not "no limit".
        limit: kind === 'none' ? null : (parseAmount(amounts[d.unit], d.unit) ?? NaN),
      })),
  };
}

/** For comparing limits; plain JSON would turn NaN into null. */
const fingerprint = (l: Limits) => JSON.stringify(l, (_k, v) => (Number.isNaN(v) ? 'unreadable' : v));

async function findUsers(query: string): Promise<Array<{ uid: string; login: string }>> {
  return getBackendSrv().get('/api/org/users/lookup', { query, limit: 50 }, undefined, { showErrorAlert: false });
}

function AmountInput({
  unit,
  value,
  onChange,
  label,
  placeholder,
  required,
}: {
  unit: Unit;
  value: string;
  onChange: (text: string) => void;
  label: string;
  placeholder?: string;
  required?: boolean;
}) {
  const v = parseAmount(value, unit);
  return (
    <Input
      value={value}
      onChange={(e) => onChange(e.currentTarget.value)}
      prefix={unit === 'usd' ? '$' : undefined}
      suffix={unit === 'tokens' ? 'tokens' : undefined}
      placeholder={placeholder}
      invalid={Number.isNaN(v) || (required && v === null)}
      aria-label={label}
      inputMode={unit === 'usd' ? 'decimal' : undefined}
      width={unit === 'usd' ? 14 : 22}
    />
  );
}

interface Props {
  /** `jsonData.limits` from the plugin's settings. */
  saved: unknown;
}

/** Monthly limits, and what everyone used this month. */
export function UsageLimits({ saved }: Props) {
  const styles = useStyles2(getStyles);
  const [stored, setStored] = useState(() => parseLimits(saved));
  const [draft, setDraft] = useState(() => draftOf(stored));
  const [usage, setUsage] = useState<AllUsage | null>(null);
  const [usageError, setUsageError] = useState('');
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [added, setAdded] = useState(0);

  const load = useCallback(
    () =>
      fetchAllUsage().then(
        (u) => {
          setUsage(u);
          setUsageError('');
        },
        (e) => setUsageError(errorText(e))
      ),
    []
  );
  useEffect(() => {
    void load();
  }, [load]);

  const { unit } = draft;
  const limits = limitsOf(draft);
  const changed = fingerprint(limits) !== fingerprint(stored);
  const limited = stored.default !== null || stored.users.some((u) => u.limit !== null);
  const defaultLimit = Number.isNaN(limits.default) ? null : limits.default;

  const rows = useMemo(() => {
    const used = usage?.users ?? [];
    const listed: Array<Row & { usage?: UserUsage }> = draft.rows.map((r) => {
      const u = used.find((x) => same(x, r));
      // Users can rename themselves; the usage has the name they use now.
      return { ...r, login: u?.login || r.login, usage: u };
    });
    for (const u of used) {
      if (!draft.rows.some((r) => same(u, r))) {
        listed.push({ uid: u.uid, login: u.login, kind: 'default', amounts: amounts('usd', null), usage: u });
      }
    }
    const amount = (r: { usage?: UserUsage }) => (unit === 'usd' ? r.usage?.cost : r.usage?.tokens) ?? 0;
    return listed.sort((a, b) => amount(b) - amount(a) || a.login.localeCompare(b.login));
  }, [draft.rows, usage, unit]);

  const change = (next: Partial<Draft>) => {
    setStatus(null);
    setDraft((d) => ({ ...d, ...next }));
  };
  const changeRow = ({ uid, login, kind, amounts }: Row, next: Partial<Row>) => {
    setStatus(null);
    const row = { uid, login, kind, amounts, ...next };
    setDraft((d) => ({
      ...d,
      rows: d.rows.some((r) => same(r, row)) ? d.rows.map((r) => (same(r, row) ? row : r)) : [...d.rows, row],
    }));
  };

  const save = async () => {
    const wrong = limits.users.find((u) => Number.isNaN(u.limit));
    if (Number.isNaN(limits.default) || wrong) {
      const example = unit === 'usd' ? '5 or 2.50' : '500k or 2000000';
      setStatus({
        ok: false,
        text: `Enter an amount for ${wrong && !Number.isNaN(limits.default) ? wrong.login : 'the default limit'}, e.g. ${example}.`,
      });
      return;
    }
    setSaving(true);
    try {
      await saveLimits(limits);
      setStored(limits);
      setDraft(draftOf(limits));
      setStatus({ ok: true, text: 'The limits apply from the next message.' });
      void load();
    } catch (e) {
      setStatus({ ok: false, text: errorText(e) });
    } finally {
      setSaving(false);
    }
  };

  const options = useCallback(
    async (query: string): Promise<Array<ComboboxOption<string>>> =>
      (await findUsers(query))
        .filter((u) => !rows.some((r) => same(r, u)))
        .map((u) => ({ value: u.uid, label: u.login })),
    [rows]
  );

  const total = (usage?.users ?? []).reduce((t, u) => ({ cost: t.cost + u.cost, tokens: t.tokens + u.tokens }), {
    cost: 0,
    tokens: 0,
  });

  return (
    <FieldSet label="Usage limits" className={styles.section}>
      <Text color="secondary">
        How much each user may use per month. At the limit, the assistant stops answering that user until the next month
        {usage && ` (${resetDay(usage.resetsAt)}, midnight UTC)`}. Admins have limits too.
      </Text>
      <div className={styles.fields}>
        <Field label="Limit by" noMargin>
          <RadioButtonGroup options={UNITS} value={unit} onChange={(v) => change({ unit: v })} aria-label="Limit by" />
        </Field>
        <Field label="Default monthly limit per user" description="Empty: no limit. 0: no access." noMargin>
          <AmountInput
            unit={unit}
            value={draft.default[unit]}
            onChange={(text) => change({ default: { ...draft.default, [unit]: text } })}
            label="Default monthly limit per user"
            placeholder="No limit"
          />
        </Field>
      </div>

      {usage && !usage.costKnown && unit === 'usd' && (
        <Alert severity={limited ? 'warning' : 'info'} title="Some costs are unknown">
          The provider doesn’t list a price for every model, and usage of those counts as $0 unless it reports the cost.
          Limit by tokens instead.
        </Alert>
      )}
      {usage?.notSaved && (
        <Alert severity={limited ? 'warning' : 'info'} title="Usage isn’t being saved">
          {usage.notSaved} Until then, the count starts over when Grafana restarts.
        </Alert>
      )}
      {usageError && (
        <Alert severity="warning" title="Couldn’t read this month’s usage">
          {usageError}
        </Alert>
      )}

      <div className={styles.head}>
        <Text element="h4">Users</Text>
        {total.tokens > 0 && (
          <Text color="secondary" variant="bodySmall">
            Everyone this month: {formatAmount(total.cost, 'usd')} · {formatTokens(total.tokens)} tokens
          </Text>
        )}
        <IconButton name="sync" tooltip="Refresh usage" onClick={() => void load()} />
      </div>
      {rows.length > 0 ? (
        <div className={styles.scroll}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>User</th>
                <th>Used this month</th>
                <th>Monthly limit</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const own = parseAmount(r.amounts[unit], unit);
                const limit = r.kind === 'none' ? null : r.kind === 'custom' ? own : defaultLimit;
                const used = (unit === 'usd' ? r.usage?.cost : r.usage?.tokens) ?? 0;
                return (
                  <tr key={r.uid || `login:${r.login}`}>
                    <td className={styles.user}>{r.login || r.uid}</td>
                    <td className={styles.used}>
                      {r.usage ? (
                        <>
                          {formatAmount(r.usage.cost, 'usd')} · {formatTokens(r.usage.tokens)} tokens
                        </>
                      ) : (
                        <Text color="secondary">Nothing yet</Text>
                      )}
                      {limit ? <UsageBar used={used} limit={limit} label={`Limit used by ${r.login}`} /> : null}
                    </td>
                    <td>
                      <div className={styles.limit}>
                        <RadioButtonGroup
                          size="sm"
                          options={KINDS}
                          value={r.kind}
                          onChange={(kind) => changeRow(r, { kind })}
                          aria-label={`Limit for ${r.login}`}
                        />
                        {r.kind === 'custom' && (
                          <AmountInput
                            unit={unit}
                            value={r.amounts[unit]}
                            onChange={(text) => changeRow(r, { amounts: { ...r.amounts, [unit]: text } })}
                            label={`Monthly limit for ${r.login}`}
                            required
                          />
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <Text color="secondary">Nobody has used the assistant this month.</Text>
      )}
      <div className={styles.add}>
        <Combobox
          key={added}
          width={36}
          options={options}
          value={null}
          placeholder="Set a limit for another user"
          aria-label="Set a limit for another user"
          onChange={(o) => {
            changeRow({ uid: o.value, login: o.label ?? '', kind: 'custom', amounts: { usd: '', tokens: '' } }, {});
            setAdded((n) => n + 1);
          }}
        />
      </div>

      {status && (
        <Alert
          title={status.ok ? 'Limits saved' : 'Couldn’t save the limits'}
          severity={status.ok ? 'success' : 'error'}
        >
          {status.text}
        </Alert>
      )}
      <div className={styles.save}>
        <Button variant="secondary" onClick={() => void save()} disabled={saving || !changed}>
          Save limits
        </Button>
        {changed && (
          <Text color="secondary" variant="bodySmall">
            Not saved yet
          </Text>
        )}
      </div>
    </FieldSet>
  );
}

const getStyles = (theme: GrafanaTheme2) => ({
  section: css({ marginTop: theme.spacing(4) }),
  fields: css({ display: 'flex', flexWrap: 'wrap', gap: theme.spacing(2, 4), margin: theme.spacing(2, 0) }),
  head: css({ display: 'flex', alignItems: 'center', gap: theme.spacing(1.5), marginBottom: theme.spacing(1) }),
  scroll: css({
    overflow: 'auto',
    maxHeight: 480,
    border: `1px solid ${theme.colors.border.weak}`,
    borderRadius: theme.shape.radius.default,
  }),
  table: css({
    width: '100%',
    'th, td': {
      padding: theme.spacing(1, 1.5),
      textAlign: 'start',
      verticalAlign: 'middle',
      borderBottom: `1px solid ${theme.colors.border.weak}`,
    },
    'tr:last-child td': { borderBottom: 'none' },
    th: {
      position: 'sticky',
      top: 0,
      zIndex: 1,
      background: theme.colors.background.secondary,
      fontSize: theme.typography.bodySmall.fontSize,
      fontWeight: theme.typography.fontWeightMedium,
      whiteSpace: 'nowrap',
    },
    // Phones: one block per user.
    [theme.breakpoints.down('md')]: {
      thead: { display: 'none' },
      'tbody, tr, td': { display: 'block' },
      tr: { padding: theme.spacing(1, 1.5), borderBottom: `1px solid ${theme.colors.border.weak}` },
      'tr:last-child': { borderBottom: 'none' },
      td: { padding: theme.spacing(0.5, 0), borderBottom: 'none' },
    },
  }),
  user: css({ wordBreak: 'break-word', minWidth: 100 }),
  used: css({
    minWidth: 170,
    fontVariantNumeric: 'tabular-nums',
    '& > div': { marginTop: theme.spacing(0.5), maxWidth: 200 },
  }),
  limit: css({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(1), minHeight: 32 }),
  add: css({ margin: theme.spacing(1.5, 0, 2) }),
  save: css({ display: 'flex', alignItems: 'center', gap: theme.spacing(1.5) }),
});
