import React, { useEffect, useState } from 'react';
import { css } from '@emotion/css';
import { AppPluginMeta, GrafanaTheme2, PluginConfigPageProps, PluginMeta } from '@grafana/data';
import { getBackendSrv } from '@grafana/runtime';
import {
  Alert,
  Button,
  Combobox,
  Field,
  FieldSet,
  IconButton,
  Input,
  InlineSwitch,
  SecretInput,
  Stack,
  Text,
  useStyles2,
} from '@grafana/ui';
import { PLUGIN_ID } from '../../constants';
import { Rule, cleanRules, parseRules } from '../../assistant/rules';
import { formatTokens, parseTokens } from '../../assistant/budget';
import { RulesEditor } from '../rules/RulesEditor';
import { saveOrgRules } from '../chat/SettingsPanel';
import { resetAssistantCaches } from '../chat/useAssistant';
import { errorText } from '../errorText';
import { parseDollars } from '../../assistant/usage';
import { UsageLimits } from './UsageLimits';

interface ModelRow {
  id: string;
  label: string;
  reasoning: boolean;
  vision?: boolean;
  /** Context window in tokens; unset = detected from the provider. */
  contextLength?: number;
  /** Context size users start with; unset = min(window, 128k). */
  defaultContext?: number;
  /** Dollars per million tokens, for providers that don't list prices. */
  promptPrice?: number;
  completionPrice?: number;
}

/** A model row on the page; `key` tells rows apart while they are edited and removed. */
type EditedModel = ModelRow & { key: number };

let lastKey = 0;
const withKey = (m: ModelRow): EditedModel => ({ ...m, key: ++lastKey });

/** "128k" where that is the whole truth, else the exact number. */
function tokenText(value?: number): string {
  const short = value ? formatTokens(value) : '';
  return !value || parseTokens(short) === value ? short : String(value);
}

/** A token count input ("128k", "1M"); empty = automatic. Text that isn't a number gives NaN. */
function TokenInput({
  value,
  onChange,
  placeholder,
}: {
  value?: number;
  onChange: (v: number | undefined) => void;
  placeholder?: string;
}) {
  const [text, setText] = useState(tokenText(value));
  const [shown, setShown] = useState(value);
  if (!Object.is(shown, value)) {
    setShown(value);
    // What the admin typed stays visible while it is invalid.
    if (!Number.isNaN(value)) {
      setText(tokenText(value));
    }
  }
  return (
    <Input
      value={text}
      invalid={Number.isNaN(value)}
      placeholder={placeholder}
      onChange={(e) => setText(e.currentTarget.value)}
      onBlur={() => {
        if (text === tokenText(value)) {
          return;
        }
        const n = text.trim() ? parseTokens(text) : undefined;
        const next = n === undefined || n > 0 ? n : NaN;
        onChange(next);
        if (!Number.isNaN(next)) {
          setText(tokenText(next));
        }
      }}
    />
  );
}

/** A price in dollars per million tokens; text that isn't one gives NaN. */
function PriceInput({ value, onChange, label }: { value?: number; onChange: (v?: number) => void; label: string }) {
  const [text, setText] = useState(value === undefined ? '' : String(value));
  return (
    <Input
      value={text}
      prefix="$"
      placeholder="unknown"
      invalid={Number.isNaN(value)}
      aria-label={label}
      inputMode="decimal"
      onChange={(e) => {
        setText(e.currentTarget.value);
        onChange(parseDollars(e.currentTarget.value) ?? undefined);
      }}
    />
  );
}

/** A model the provider offers (from /provider/check). */
interface ProviderModel {
  id: string;
  name?: string;
  contextLength?: number;
  vision: boolean;
  reasoning: boolean;
  promptPrice?: string;
  completionPrice?: string;
}

interface CheckResult {
  models?: ProviderModel[];
  modelsError?: string;
  modelOk?: boolean;
  modelError?: string;
}

function checkProvider(body: { url?: string; apiKey?: string; model?: string }): Promise<CheckResult> {
  return getBackendSrv().post(`/api/plugins/${PLUGIN_ID}/resources/provider/check`, body, { showErrorAlert: false });
}

/** "DeepSeek V4 · 1M context · $0.035 in / $0.22 out per M tokens · images" */
function describeModel(m: ProviderModel): string {
  return [
    m.name,
    m.contextLength ? `${formatTokens(m.contextLength)} context` : '',
    m.promptPrice && m.completionPrice ? `$${m.promptPrice} in / $${m.completionPrice} out per M tokens` : '',
    m.vision ? 'images' : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Placeholder of an automatic token count: "auto (128k)". */
function autoText(tokens?: number): string {
  return tokens && Number.isFinite(tokens) ? `auto (${formatTokens(tokens)})` : 'auto';
}

/** The server part of an API URL. */
function hostOf(url: string): string {
  try {
    return new URL(url.trim()).host;
  } catch {
    return url.trim();
  }
}

const DEFAULT_URL = 'https://openrouter.ai/api/v1';

interface JsonData {
  providerUrl?: string;
  models?: ModelRow[];
  defaultModel?: string;
  defaultEffort?: string;
  orgRules?: unknown;
}

export type AppConfigProps = PluginConfigPageProps<AppPluginMeta<JsonData>>;

const EFFORTS = ['none', 'low', 'medium', 'high'].map((e) => ({ label: e, value: e }));

/** Admin configuration: provider key, allowed models, defaults, org rules. */
export default function AppConfig({ plugin }: AppConfigProps) {
  const styles = useStyles2(getStyles);
  const { enabled, pinned, jsonData, secureJsonFields } = plugin.meta;
  const [providerUrl, setProviderUrl] = useState(jsonData?.providerUrl ?? DEFAULT_URL);
  const [savedUrl, setSavedUrl] = useState(providerUrl);
  const [apiKey, setApiKey] = useState('');
  const [keySet, setKeySet] = useState(Boolean(secureJsonFields?.apiKey));
  // Reset was clicked: the saved key goes away on save, unless a new one is entered.
  const [keyReset, setKeyReset] = useState(false);
  const [models, setModels] = useState<EditedModel[]>(() =>
    (jsonData?.models?.length
      ? jsonData.models
      : [{ id: 'deepseek/deepseek-v4.1-flash-1214', label: 'DeepSeek V4.1 Flash', reasoning: true, vision: true }]
    ).map(withKey)
  );
  const [defaultModel, setDefaultModel] = useState(jsonData?.defaultModel ?? models[0]?.id);
  const [defaultEffort, setDefaultEffort] = useState(jsonData?.defaultEffort ?? 'low');
  const [orgRules, setOrgRules] = useState<Rule[]>(parseRules(jsonData?.orgRules));
  const [orgDraft, setOrgDraft] = useState<Rule[] | null>(null);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  // Context windows detected from the provider, shown as placeholders.
  const [detected, setDetected] = useState<Record<string, { contextLength?: number; defaultContext?: number }>>({});
  useEffect(() => {
    getBackendSrv()
      .get(`/api/plugins/${PLUGIN_ID}/resources/config`, undefined, undefined, { showErrorAlert: false })
      .then((c: { models?: Array<{ id: string; contextLength?: number; defaultContext?: number }> }) =>
        setDetected(Object.fromEntries((c.models ?? []).map((m) => [m.id, m])))
      )
      .catch(() => {});
  }, []);

  // The provider's models: suggestions for model IDs, and their capabilities.
  const [offered, setOffered] = useState<ProviderModel[]>([]);
  const [check, setCheck] = useState<{ ok: boolean; text: string } | null>(null);
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    checkProvider({})
      .then((r) => setOffered(r.models ?? []))
      .catch(() => {});
  }, []);
  const offeredById = new Map(offered.map((m) => [m.id, m]));

  /** The provider doesn't say what the model costs (OpenRouter reports it with every answer). */
  const needsPrice = (m: ModelRow) =>
    m.promptPrice !== undefined ||
    m.completionPrice !== undefined ||
    (m.id.trim() !== '' &&
      offered.length > 0 &&
      !offeredById.get(m.id.trim())?.promptPrice &&
      !/(^|\.)openrouter\.ai$/.test(hostOf(providerUrl)));

  const testConnection = async () => {
    setChecking(true);
    setCheck(null);
    const model = models.find((m) => m.id === defaultModel)?.id ?? models.find((m) => m.id.trim())?.id;
    try {
      const r = await checkProvider({ url: providerUrl, apiKey: apiKey || undefined, model });
      if (r.models) {
        setOffered(r.models);
      }
      const problems = [r.modelsError, r.modelError && `${model}: ${r.modelError}`].filter(Boolean);
      setCheck(
        problems.length
          ? { ok: false, text: problems.join('\n') }
          : {
              ok: true,
              text: `The provider offers ${r.models?.length ?? 0} models${model ? `, and ${model} answered` : ''}.`,
            }
      );
    } catch (e) {
      setCheck({ ok: false, text: errorText(e) });
    } finally {
      setChecking(false);
    }
  };

  const updateModel = (i: number, patch: Partial<ModelRow>) =>
    setModels(models.map((m, j) => (i === j ? { ...m, ...patch } : m)));

  /** A new model ID: fill in what the provider says about it. */
  const changeModelId = (i: number, id: string) => {
    const known = offeredById.get(id.trim());
    const row = models[i];
    const noPrice = { promptPrice: undefined, completionPrice: undefined };
    // A label the admin typed stays; one that came from the previous ID is replaced.
    const automatic = !row.label || row.label === row.id || row.label === offeredById.get(row.id.trim())?.name;
    updateModel(
      i,
      known
        ? {
            id,
            ...noPrice,
            label: automatic ? (known.name ?? id) : row.label,
            reasoning: known.reasoning,
            vision: known.vision,
          }
        : { id, ...noPrice, ...(automatic ? { label: '' } : {}) }
    );
  };

  const save = async () => {
    setStatus(null);
    const clean = models
      .filter((m) => m.id.trim())
      .map(({ key: _key, ...m }) => ({ ...m, id: m.id.trim(), label: m.label.trim() || m.id.trim() }));
    if (clean.length === 0) {
      setStatus({ ok: false, text: 'Add at least one model.' });
      return;
    }
    const invalid = clean.find((m) => Number.isNaN(m.contextLength) || Number.isNaN(m.defaultContext));
    if (invalid) {
      setStatus({ ok: false, text: `The context size of ${invalid.label} is not a number. Use e.g. 128k or 200000.` });
      return;
    }
    const priced = clean.find(
      (m) =>
        Number.isNaN(m.promptPrice) ||
        Number.isNaN(m.completionPrice) ||
        (m.promptPrice === undefined) !== (m.completionPrice === undefined)
    );
    if (priced) {
      setStatus({ ok: false, text: `Enter both prices of ${priced.label} in dollars, e.g. 0.25, or neither.` });
      return;
    }
    if (keySet && !apiKey && hostOf(providerUrl) !== hostOf(savedUrl)) {
      // Otherwise the next message would send the old provider's key to the new server.
      setStatus({
        ok: false,
        text: `The saved API key is for ${hostOf(savedUrl)}. To use ${hostOf(providerUrl)}, click Reset next to the key and enter the key for it.`,
      });
      return;
    }
    const removeKey = keyReset && !apiKey;
    try {
      // Merge into the stored settings so rules saved separately are kept.
      const current = await getBackendSrv().get(`/api/plugins/${PLUGIN_ID}/settings`);
      await getBackendSrv().post(`/api/plugins/${PLUGIN_ID}/settings`, {
        enabled: current.enabled ?? enabled ?? true,
        pinned: current.pinned ?? pinned ?? true,
        jsonData: {
          ...(current.jsonData ?? jsonData ?? {}),
          providerUrl: providerUrl.trim(),
          models: clean,
          defaultModel: clean.some((m) => m.id === defaultModel) ? defaultModel : clean[0].id,
          defaultEffort,
          // Rules edited but not saved with their own button are saved too.
          ...(orgDraft ? { orgRules: cleanRules(orgDraft) } : {}),
        },
        ...(apiKey || removeKey ? { secureJsonData: { apiKey } } : {}),
      });
      if (apiKey) {
        setKeySet(true);
        setApiKey('');
      }
      setKeyReset(false);
      setSavedUrl(providerUrl);
      resetAssistantCaches();
      if (orgDraft) {
        setOrgRules(cleanRules(orgDraft));
      }
      setStatus({
        ok: true,
        text: removeKey
          ? 'The API key was removed. The assistant can’t answer until you enter one.'
          : 'If the assistant is open next to this page, close and open it again to see the changes.',
      });
    } catch (e) {
      setStatus({ ok: false, text: errorText(e) });
    }
  };

  return (
    <div className={styles.page}>
      <FieldSet label="Model provider">
        <Text color="secondary">
          Any OpenAI-compatible API. OpenRouter gives access to many models with one key; the key is stored encrypted
          and never sent to browsers.
        </Text>
        <Field label="API URL" className={styles.field}>
          <Input
            value={providerUrl}
            onChange={(e) => setProviderUrl(e.currentTarget.value)}
            placeholder={DEFAULT_URL}
          />
        </Field>
        <Field
          label="API key"
          description="Required. If your server needs no key, enter any text."
          className={styles.field}
        >
          <SecretInput
            isConfigured={keySet}
            value={apiKey}
            onChange={(e) => setApiKey(e.currentTarget.value)}
            onReset={() => {
              setKeySet(false);
              setKeyReset(true);
            }}
            placeholder="sk-or-…"
          />
        </Field>
        <Stack direction="column" gap={1}>
          <div>
            <Button
              variant="secondary"
              icon={checking ? 'spinner' : 'heart-rate'}
              disabled={checking}
              onClick={testConnection}
            >
              Test connection
            </Button>
          </div>
          {check && (
            <Alert
              title={check.ok ? 'The provider works' : 'The provider check failed'}
              severity={check.ok ? 'success' : 'error'}
              onRemove={() => setCheck(null)}
            >
              <div className={styles.preLine}>{check.text}</div>
            </Alert>
          )}
        </Stack>
      </FieldSet>

      <FieldSet label="Recommended models">
        <Text color="secondary">
          Shown first in the model picker, with your settings. Users can also pick any other model the provider offers.
        </Text>
        <div className={styles.models}>
          {models.map((m, i) => (
            <div key={m.key} className={styles.modelCard}>
              <div className={styles.modelMain}>
                <Field label="Model ID" className={styles.grow2}>
                  <>
                    <Input
                      value={m.id}
                      list={offered.length ? 'provider-models' : undefined}
                      onChange={(e) => changeModelId(i, e.currentTarget.value)}
                      placeholder="provider/model"
                    />
                    {offeredById.has(m.id.trim()) ? (
                      <div className={styles.hint}>{describeModel(offeredById.get(m.id.trim())!)}</div>
                    ) : (
                      m.id.trim() &&
                      offered.length > 0 && (
                        <div className={styles.hint}>
                          <Text color="warning" variant="bodySmall">
                            Not in the provider’s model list
                          </Text>
                        </div>
                      )
                    )}
                  </>
                </Field>
                <Field label="Label" className={styles.grow1}>
                  <Input
                    value={m.label}
                    onChange={(e) => updateModel(i, { label: e.currentTarget.value })}
                    placeholder="Shown in the picker"
                  />
                </Field>
                <IconButton
                  className={styles.remove}
                  name="trash-alt"
                  tooltip="Remove model"
                  onClick={() => setModels(models.filter((_, j) => j !== i))}
                />
              </div>
              <div className={styles.modelMain}>
                <Field label="Context window" description="Empty: from the provider" className={styles.small}>
                  <TokenInput
                    value={m.contextLength}
                    onChange={(v) => updateModel(i, { contextLength: v })}
                    placeholder={autoText(detected[m.id]?.contextLength ?? offeredById.get(m.id.trim())?.contextLength)}
                  />
                </Field>
                <Field label="Default context" description="Users can pick another" className={styles.small}>
                  <TokenInput
                    value={m.defaultContext}
                    onChange={(v) => updateModel(i, { defaultContext: v })}
                    placeholder={autoText(
                      detected[m.id]?.defaultContext ??
                        (offeredById.get(m.id.trim())?.contextLength
                          ? Math.min(offeredById.get(m.id.trim())!.contextLength!, 128000)
                          : undefined)
                    )}
                  />
                </Field>
                <Field label="Reasoning" description="Effort picker">
                  <InlineSwitch
                    value={m.reasoning}
                    onChange={(e) => updateModel(i, { reasoning: e.currentTarget.checked })}
                    aria-label="Reasoning"
                  />
                </Field>
                <Field label="Images" description="Screenshot tool">
                  <InlineSwitch
                    value={Boolean(m.vision)}
                    onChange={(e) => updateModel(i, { vision: e.currentTarget.checked })}
                    aria-label="Accepts images"
                  />
                </Field>
                {needsPrice(m) && (
                  <>
                    <Field label="Input price" description="$ per million tokens" className={styles.small}>
                      <PriceInput
                        key={m.id}
                        label={`Input price of ${m.label || m.id}`}
                        value={m.promptPrice}
                        onChange={(v) => updateModel(i, { promptPrice: v })}
                      />
                    </Field>
                    <Field label="Output price" description="Needed for usage limits" className={styles.small}>
                      <PriceInput
                        key={m.id}
                        label={`Output price of ${m.label || m.id}`}
                        value={m.completionPrice}
                        onChange={(v) => updateModel(i, { completionPrice: v })}
                      />
                    </Field>
                  </>
                )}
              </div>
            </div>
          ))}
          <datalist id="provider-models">
            {offered.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </datalist>
          <div>
            <Button
              size="sm"
              variant="secondary"
              icon="plus"
              onClick={() => setModels([...models, withKey({ id: '', label: '', reasoning: false, vision: false })])}
            >
              Add model
            </Button>
          </div>
        </div>
        <Stack gap={2}>
          <Field label="Default model">
            <Combobox
              width={36}
              options={models.filter((m) => m.id).map((m) => ({ label: m.label || m.id, value: m.id }))}
              value={defaultModel}
              onChange={(v) => setDefaultModel(v.value)}
            />
          </Field>
          <Field label="Default reasoning effort">
            <Combobox width={20} options={EFFORTS} value={defaultEffort} onChange={(v) => setDefaultEffort(v.value)} />
          </Field>
        </Stack>
      </FieldSet>

      <FieldSet label="Organization rules">
        <Text color="secondary">
          Instructions added to every conversation, for every user; users can’t remove them. Describe your data and
          conventions here (which data source holds what, units, naming).
        </Text>
        <div className={styles.field}>
          <RulesEditor
            rules={orgRules}
            onDraftChange={setOrgDraft}
            onSave={async (rules) => {
              try {
                await saveOrgRules(rules);
              } catch (e) {
                throw new Error(errorText(e));
              }
              setOrgRules(rules);
              resetAssistantCaches();
            }}
            placeholder="e.g. Sensor data is in the “Prod Postgres” data source"
            emptyText="No organization rules."
            saveLabel="Save rules"
          />
        </div>
      </FieldSet>

      {status && (
        <Alert title={status.ok ? 'Saved' : 'Couldn’t save'} severity={status.ok ? 'success' : 'error'}>
          {status.text}
        </Alert>
      )}
      <div>
        <Button onClick={save}>Save settings</Button>
      </div>

      <UsageLimits saved={(jsonData as { limits?: unknown } | undefined)?.limits} />
    </div>
  );
}

export type { PluginMeta };

const getStyles = (theme: GrafanaTheme2) => ({
  page: css({ display: 'flex', flexDirection: 'column', gap: theme.spacing(2), maxWidth: 900 }),
  field: css({ marginTop: theme.spacing(1) }),
  hint: css({
    marginTop: theme.spacing(0.5),
    fontSize: theme.typography.bodySmall.fontSize,
    color: theme.colors.text.secondary,
  }),
  preLine: css({ whiteSpace: 'pre-line', wordBreak: 'break-word' }),
  models: css({ display: 'flex', flexDirection: 'column', gap: theme.spacing(1), marginBottom: theme.spacing(2) }),
  modelCard: css({
    display: 'flex',
    flexDirection: 'column',
    gap: theme.spacing(1),
    padding: theme.spacing(1.5, 2, 0.5),
    border: `1px solid ${theme.colors.border.weak}`,
    borderRadius: theme.shape.radius.default,
  }),
  modelMain: css({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'flex-start',
    columnGap: theme.spacing(2),
    '& > div': { marginBottom: theme.spacing(1) },
  }),
  grow2: css({ flex: '2 1 240px' }),
  grow1: css({ flex: '1 1 160px' }),
  small: css({ flex: '0 1 170px' }),
  remove: css({ marginTop: theme.spacing(3.5) }),
});
